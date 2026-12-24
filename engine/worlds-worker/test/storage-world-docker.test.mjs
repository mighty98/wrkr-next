import {fileURLToPath} from 'node:url';
// End-to-end storage worlds on a real Docker engine: a committed program of
// one language runs in its process world while a storage world runs the data
// stores it binds through the environment as owned engines of pinned images.
// The repository's own migrations build each schema, a synthetic dataset is
// checked against that schema and seeded, both determinism runs start from
// the same seeded snapshot, and the receipt reads a real engine of the
// repository's product as calibrated and a stand-in product as simulated.
//
// Opt-in: WORLDS_STORAGE_WORLD_E2E=1 (optionally
// WORLDS_STORAGE_WORLD_CASES=go-postgres,python-postgres,...). Needs Docker
// and network access to pull engine and base images and build toolchains.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { validateComposedWorldEvidence } from '@thewrkr/worlds-contracts/composed-world';
import { storageCutOutcomes, storageDatasetRecords, validateStorageWorldEvidence } from '@thewrkr/worlds-contracts/storage-world';
import { networkCutOutcomes } from '@thewrkr/worlds-contracts/network-world';
import { createRepositoryRuntimeAssuranceAdapter } from '@thewrkr/worlds-intake/repository/repository-assurance-adapter';
import { processWorldDiscovery } from '@thewrkr/worlds-intake/core/process-boundary-discovery';
import { discoverNetworkBoundaryInventory } from '@thewrkr/worlds-intake/network/network-boundary-discovery';
import { DockerBackend } from '@thewrkr/worlds-worker/container/oci';
import { storageWorldDiscovery } from '@thewrkr/worlds-worker/storage/storage-world';
import { networkWorldDiscovery } from '@thewrkr/worlds-worker/network/network-world';
import { ratesContract } from '../../worlds-boundary/test/fixtures/network-world.mjs';
import { validateModuleTierWorldEvidence } from '@thewrkr/worlds-contracts/module-tier';
import { discoverRepositoryModuleTierBoundaries } from '@thewrkr/worlds-intake/module/module-tier-discovery';
import { moduleAdapterRegistry } from '@thewrkr/worlds-intake/module/module-world-discovery';

const enabled = process.env.WORLDS_STORAGE_WORLD_E2E === '1';
const fixtures = fileURLToPath(new URL('./fixtures/storage-world/', import.meta.url));
const sql = tables => ({ kind: 'sql-rows', tables });

const CASES = [
  { id: 'go-postgres', entry: 'main.go', argv: ['W-9'], engines: { postgres: { profile: 'postgres-16', label: 'calibrated', tool: 'golang-migrate', dataset: sql([{ name: 'orders', rows: [{ sku: 'A-1', quantity: 2 }, { sku: 'B-2', quantity: 5 }] }]), diff: [{ name: 'orders', added: 1, removed: 0 }] } },
    stdout: 'A-1=2\nB-2=5\nW-9=3\n' },
  { id: 'python-postgres', entry: 'orders/__main__.py', argv: ['P-9'], engines: { postgres: { profile: 'postgres-18', label: 'calibrated', tool: 'alembic', dataset: sql([{ name: 'orders', rows: [{ sku: 'A-1', quantity: 2 }] }]), diff: [{ name: 'orders', added: 1, removed: 0 }] } },
    stdout: 'A-1=2\nP-9=2\n' },
  { id: 'node-postgres', entry: 'cli.js', argv: ['N-9'], engines: { postgres: { profile: 'postgres-15', label: 'calibrated', tool: 'knex', dataset: sql([{ name: 'orders', rows: [{ sku: 'A-1', quantity: 2 }] }]), diff: [{ name: 'orders', added: 1, removed: 0 }] } },
    stdout: 'A-1=2\nN-9=1\n' },
  { id: 'spring-mysql', entry: 'Dockerfile', argv: [], engines: { mysql: { profile: 'mysql-8.0', label: 'calibrated', tool: 'flyway', dataset: sql([{ name: 'items', rows: [{ name: 'bolt', price: '1.25' }] }]), diff: [{ name: 'items', added: 1, removed: 0 }] } },
    stdout: 'bolt=1.25\nwidget=2.50\n' },
  { id: 'rails-postgres', entry: 'Dockerfile', argv: [], engines: { postgres: { profile: 'postgres-16', label: 'calibrated', tool: 'rails', dataset: sql([{ name: 'users', rows: [{ email: 'ada@example.test', created_at: '2024-01-01T00:00:00Z', updated_at: '2024-01-01T00:00:00Z' }] }]), diff: [{ name: 'users', added: 1, removed: 0 }] } },
    stdout: 'ada@example.test\nnew@example.test\n' },
  { id: 'node-redis', entry: 'cli.js', argv: [], engines: { redis: { profile: 'redis-7.4', label: 'calibrated', tool: null, dataset: { kind: 'redis-keys', keys: [{ key: 'greeting', type: 'string', value: 'hello' }, { key: 'recent', type: 'list', value: ['a', 'b'] }] }, diff: [{ name: 'keys', added: 2, removed: 1 }] } },
    stdout: 'greeting=hello\nvisits=1\nrecent=a,b,c\n' },
  { id: 'python-minio', entry: 'reports/__main__.py', argv: [], engines: { s3: { profile: 'minio-2026.08', label: 'simulated', tool: null, dataset: { kind: 'objects', buckets: [{ name: 'reports', objects: [{ key: '2024/jan.txt', content: 'total=3\n', contentType: 'text/plain' }] }] }, diff: [{ name: 'reports', added: 1, removed: 0 }] } },
    stdout: 'reports/2024/jan.txt\nreports/summary.txt\n' },
];
const selected = new Set((process.env.WORLDS_STORAGE_WORLD_CASES ?? CASES.map(item => item.id).join(',')).split(',').filter(Boolean));

function repository(id) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `pw-storage-${id}-`));
  fs.cpSync(path.join(fixtures, id), directory, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' });
  git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', id);
  const cacheDirectory = fs.mkdtempSync(path.join(process.env.WORLDS_STORAGE_WORLD_CACHE ?? os.tmpdir(), 'pw-storage-cache-'));
  return { repository: directory, revision: git('rev-parse', 'HEAD').trim(), repositoryId: `storage-${id}`, cacheDirectory };
}
const emptyInputs = { arguments: [], argv: [], env: {}, stdin: null, files: [] };
/** The process tier: every exact process channel except the variables the storage world binds, plus argv when the case passes one. */
function processPlan(discovery, argv, bound) {
  const cuts = discovery.inventory.candidates.filter(candidate => candidate.completeness === 'exact' && candidate.coordinate.kind === 'process' && candidate.coordinate.channel !== 'env' && (candidate.coordinate.channel !== 'argv' || argv.length > 0) && !bound.has(candidate.coordinate.name))
    .map(candidate => ({ candidateId: candidate.id, operations: candidate.operations, capabilities: candidate.capabilities, controlId: null }));
  return { kind: 'WorldsWorldPlan', version: 1, inventoryDigest: discovery.inventory.digest, inputs: { ...emptyInputs, argv }, cuts, controls: null, networkModels: [], clock: null, randomSeed: null };
}
function storagePlan(storage, wanted) {
  const offers = storage.engines.filter(offer => Object.hasOwn(wanted, offer.engine));
  assert.deepEqual(offers.map(offer => offer.engine).sort(), Object.keys(wanted).sort(), `discovery offers ${Object.keys(wanted).join(', ')}`);
  const records = offer => storageDatasetRecords(wanted[offer.engine].dataset) > 0;
  const plan = { kind: 'WorldsWorldPlan', version: 1, inventoryDigest: storage.inventory.digest, inputs: emptyInputs, controls: null, networkModels: [], clock: null, randomSeed: null,
    cuts: offers.map(offer => ({ candidateId: offer.candidateId, operations: ['*'], capabilities: records(offer) ? ['observe', 'seed'] : ['observe'], controlId: null })) };
  return { offers, world: { inventory: storage.inventory, plan, datasets: Object.fromEntries(offers.map(offer => [offer.candidateId, wanted[offer.engine].dataset])) } };
}

for (const scenario of CASES) {
  test(`a ${scenario.id} program runs against owned, migrated and seeded data stores`, { skip: !enabled || !selected.has(scenario.id), timeout: 3_600_000 }, async () => {
    const source = repository(scenario.id);
    const backend = new DockerBackend({ timeoutMs: 1_800_000 });
    const adapter = createRepositoryRuntimeAssuranceAdapter({ backend, allowBuildNetwork: true, timeoutMs: 300_000, memoryMiB: 1024, cpus: 2 });
    const storage = storageWorldDiscovery({ source, entryPath: scenario.entry, repositoryName: source.repositoryId });
    const { offers, world } = storagePlan(storage, scenario.engines);
    for (const offer of offers) {
      assert.equal(offer.profile.id, scenario.engines[offer.engine].profile, `${offer.engine} runs the pinned profile the repository declares`);
      assert.equal(offer.schema.tool, scenario.engines[offer.engine].tool);
    }
    const bound = new Set(offers.flatMap(offer => offer.binding.env));
    const processDiscovery = processWorldDiscovery(source, { entryPath: scenario.entry });
    const plan = processPlan(processDiscovery, scenario.argv, bound);
    const result = await adapter.execute({ source, node: { id: 'execute', role: 'trigger', code: 'executed', fidelity: 'real' }, signal: AbortSignal.timeout(3_500_000),
      input: { scriptPath: scenario.entry, world: plan, storageWorld: world } });
    assert.equal(result.output.exitCode, 0, result.output.stdout + result.output.stderr);
    assert.equal(result.output.stdout, scenario.stdout);
    assert.equal(result.evidence.network, 'owned-storage-world');
    assert.equal(result.evidence.determinismRuns, 2, 'both runs started from the same seeded state and agreed');
    const composed = validateComposedWorldEvidence(result.evidence, { storageWorld: world });
    assert.deepEqual(composed.receipts.map(receipt => receipt.tier), ['process', 'storage']);
    const outcomes = storageCutOutcomes(validateStorageWorldEvidence(result.evidence.storageWorld, world), Date.now());
    for (const cut of outcomes.cuts) {
      const expected = scenario.engines[cut.engine];
      assert.equal(cut.fidelity.label, expected.label, `${cut.engine} reads ${expected.label}`);
      assert.notEqual(cut.fidelity.label, 'live');
      assert.equal(cut.satisfied, true, cut.reasons.join(', '));
      assert.equal(cut.schema.tool, expected.tool);
      assert.deepEqual(cut.diff.groups, expected.diff);
      if (cut.observation === 'commands') assert.ok(cut.calls > 0, `${cut.engine} saw the program's commands`);
    }
  });
}

/** The Go order CLI whose rows postgres stamps with DEFAULT now(), with or without the world's wall clock cut. */
async function clockedOrders(withClock) {
  const source = repository('go-postgres-clock');
  const backend = new DockerBackend({ timeoutMs: 1_800_000 });
  const adapter = createRepositoryRuntimeAssuranceAdapter({ backend, allowBuildNetwork: true, timeoutMs: 300_000, memoryMiB: 1024, cpus: 2 });
  const storage = storageWorldDiscovery({ source, entryPath: 'main.go', repositoryName: source.repositoryId });
  // created_at has a default, so the seed leaves it to the engine.
  const { offers, world } = storagePlan(storage, { postgres: { dataset: sql([{ name: 'orders', rows: [{ sku: 'A-1', quantity: 2 }] }]) } });
  const processDiscovery = processWorldDiscovery(source, { entryPath: 'main.go' });
  const plan = processPlan(processDiscovery, ['W-9'], new Set(offers.flatMap(offer => offer.binding.env)));
  if (withClock) {
    const clocks = processDiscovery.inventory.candidates.filter(candidate => candidate.completeness === 'exact' && candidate.coordinate.kind === 'clock' && candidate.coordinate.source === 'wall');
    assert.ok(clocks.length, 'time.Now is a wall clock boundary');
    plan.cuts.push(...clocks.map(candidate => ({ candidateId: candidate.id, operations: candidate.operations, capabilities: candidate.capabilities, controlId: null })));
    plan.clock = { start: '2030-01-02T03:04:05.000Z', stepMs: 0 };
  }
  return { world, run: () => adapter.execute({ source, node: { id: 'execute', role: 'trigger', code: 'executed', fidelity: 'real' }, signal: AbortSignal.timeout(3_500_000), input: { scriptPath: 'main.go', world: plan, storageWorld: world } }) };
}

test('postgres stamps DEFAULT now() with the world clock, so two runs agree', { skip: !enabled || !selected.has('go-postgres-clock'), timeout: 3_600_000 }, async () => {
  const { world, run } = await clockedOrders(true);
  const result = await run();
  assert.equal(result.output.exitCode, 0, result.output.stdout + result.output.stderr);
  assert.equal(result.output.stdout, 'ran=2030-01-02T03:04:05Z\nA-1=2@2030-01-02T03:04:05Z\nW-9=3@2030-01-02T03:04:05Z\n', 'the seed and the program\'s insert are stamped with the world instant');
  assert.equal(result.evidence.determinismRuns, 2, 'both runs ended in the same stored state');
  const validated = validateStorageWorldEvidence(result.evidence.storageWorld, world);
  const outcomes = storageCutOutcomes(validated, Date.now());
  assert.deepEqual(outcomes.cuts.map(cut => [cut.engine, cut.satisfied, cut.clock?.mechanism, cut.clock?.wall, cut.clock?.instants, cut.clock?.installed]),
    [['postgres', true, 'engine-preload-guest', 'frozen', ['2030-01-02T03:04:05.000Z'], true]], 'the receipt records how the engine clock was cut');
  assert.ok(!outcomes.gaps.some(gap => gap.code === 'storage-engine-clock-uncut'), JSON.stringify(outcomes.gaps));
});

test('without a world clock, DEFAULT now() differs between runs and the proof is refused', { skip: !enabled || !selected.has('go-postgres-clock'), timeout: 3_600_000 }, async () => {
  const { run } = await clockedOrders(false);
  await assert.rejects(run(), error => error.code === 'PROCESS_WORLD_NONDETERMINISTIC', 'the host clock leaks into what the runs store and print');
});

test('a Go program runs in one world of process, network and storage tiers', { skip: !enabled || !selected.has('go-postgres-network'), timeout: 3_600_000 }, async () => {
  const source = repository('go-postgres-network');
  const backend = new DockerBackend({ timeoutMs: 1_800_000 });
  const KEYS = { 'grpc-replay-checkpoint': randomBytes(32), 'opaque-tls-replay-checkpoint': randomBytes(32), 'domain-simulator-gateway': randomBytes(32) };
  const networkCapabilities = { checkpointDirectory: fs.mkdtempSync(path.join(os.tmpdir(), 'pw-storage-checkpoints-')), secretStore: { admissionKey: purpose => Buffer.from(KEYS[purpose]) } };
  const adapter = createRepositoryRuntimeAssuranceAdapter({ backend, allowBuildNetwork: true, timeoutMs: 300_000, memoryMiB: 1024, cpus: 2, networkWorld: networkCapabilities });
  const storage = storageWorldDiscovery({ source, entryPath: 'main.go', repositoryName: source.repositoryId });
  const { offers, world } = storagePlan(storage, { postgres: { dataset: sql([{ name: 'orders', rows: [{ sku: 'A-1', quantity: 2 }] }]) } });
  const network = networkWorldDiscovery({ capabilities: networkCapabilities, inventory: discoverNetworkBoundaryInventory({ repository: source.repository, revision: source.revision, entry: { path: 'main.go', symbol: null }, repositoryName: source.repositoryId }) });
  const rates = network.standIns.find(offer => offer.authority === 'api.rates.example.com:443');
  const contract = ratesContract({ name: 'rates-storage' });
  const networkPlan = { kind: 'WorldsWorldPlan', version: 1, inventoryDigest: network.inventory.digest, inputs: emptyInputs, controls: null, clock: null, randomSeed: null,
    cuts: [{ candidateId: rates.candidateId, operations: ['/v1/rates'], capabilities: ['observe', 'respond'], controlId: 'rates' }], networkModels: [{ id: 'rates', kind: 'state-machine', reference: contract.digest }] };
  const processDiscovery = processWorldDiscovery(source, { entryPath: 'main.go' });
  const plan = processPlan(processDiscovery, [], new Set(offers.flatMap(offer => offer.binding.env)));
  const result = await adapter.execute({ source, node: { id: 'execute', role: 'trigger', code: 'executed', fidelity: 'real' }, signal: AbortSignal.timeout(3_500_000),
    input: { scriptPath: 'main.go', world: plan, networkWorld: { inventory: network.inventory, plan: networkPlan, stateMachines: { [contract.digest]: contract } }, storageWorld: world } });
  assert.equal(result.output.exitCode, 0, result.output.stdout + result.output.stderr);
  assert.equal(result.output.stdout, 'A-1=2\nRATE-1.1=3\n');
  const composed = validateComposedWorldEvidence(result.evidence, { networkPlan, networkInventory: network.inventory, storageWorld: world });
  assert.deepEqual(composed.receipts.map(receipt => receipt.tier), ['process', 'network', 'storage']);
  assert.deepEqual(networkCutOutcomes(composed.network, Date.now()).cuts.map(cut => [cut.authority, cut.satisfied]), [['api.rates.example.com:443', true]]);
  assert.deepEqual(storageCutOutcomes(composed.storage, Date.now()).cuts.map(cut => [cut.engine, cut.fidelity.label, cut.satisfied]), [['postgres', 'calibrated', true]]);
});

test('a Go program runs in one world of module, process, network and storage tiers', { skip: !enabled || !selected.has('go-postgres-network-module'), timeout: 3_600_000 }, async () => {
  const source = repository('go-postgres-network-module');
  const backend = new DockerBackend({ timeoutMs: 1_800_000 });
  const KEYS = { 'grpc-replay-checkpoint': randomBytes(32), 'opaque-tls-replay-checkpoint': randomBytes(32), 'domain-simulator-gateway': randomBytes(32) };
  const networkCapabilities = { checkpointDirectory: fs.mkdtempSync(path.join(os.tmpdir(), 'pw-storage-checkpoints-')), secretStore: { admissionKey: purpose => Buffer.from(KEYS[purpose]) } };
  const adapter = createRepositoryRuntimeAssuranceAdapter({ backend, allowBuildNetwork: true, timeoutMs: 300_000, memoryMiB: 1024, cpus: 2, networkWorld: networkCapabilities });
  const storage = storageWorldDiscovery({ source, entryPath: 'main.go', repositoryName: source.repositoryId });
  const { offers, world } = storagePlan(storage, { postgres: { dataset: sql([{ name: 'orders', rows: [{ sku: 'A-1', quantity: 2 }] }]) } });
  const network = networkWorldDiscovery({ capabilities: networkCapabilities, inventory: discoverNetworkBoundaryInventory({ repository: source.repository, revision: source.revision, entry: { path: 'main.go', symbol: null }, repositoryName: source.repositoryId }) });
  const rates = network.standIns.find(offer => offer.authority === 'api.rates.example.com:443');
  const contract = ratesContract({ name: 'rates-storage' });
  const networkPlan = { kind: 'WorldsWorldPlan', version: 1, inventoryDigest: network.inventory.digest, inputs: emptyInputs, controls: null, clock: null, randomSeed: null,
    cuts: [{ candidateId: rates.candidateId, operations: ['/v1/rates'], capabilities: ['observe', 'respond'], controlId: 'rates' }], networkModels: [{ id: 'rates', kind: 'state-machine', reference: contract.digest }] };
  const processDiscovery = processWorldDiscovery(source, { entryPath: 'main.go' });
  const plan = processPlan(processDiscovery, [], new Set(offers.flatMap(offer => offer.binding.env)));
  const module = discoverRepositoryModuleTierBoundaries({ source, entryPath: 'main.go' });
  const quantity = module.inventory.candidates.find(candidate => candidate.coordinate.exportName === 'Quantity' && candidate.completeness === 'exact');
  assert.ok(quantity, 'discovery proves the pricing call site');
  const modulePlan = { kind: 'WorldsWorldPlan', version: 1, inventoryDigest: module.inventory.digest, inputs: emptyInputs, networkModels: [], clock: null, randomSeed: null,
    cuts: [{ candidateId: quantity.id, operations: ['Quantity'], capabilities: ['respond'], controlId: 'pricing' }],
    controls: { schemaVersion: 1, ports: [{ id: 'pricing', kind: 'boundary', operations: { Quantity: { mode: 'sync', outcomes: [{ kind: 'return', value: 7, committed: true, ticks: 0 }] } } }] } };
  const result = await adapter.execute({ source, node: { id: 'execute', role: 'trigger', code: 'executed', fidelity: 'real' }, signal: AbortSignal.timeout(3_500_000),
    input: { scriptPath: 'main.go', world: plan, networkWorld: { inventory: network.inventory, plan: networkPlan, stateMachines: { [contract.digest]: contract } }, storageWorld: world, moduleTier: modulePlan } });
  assert.equal(result.output.exitCode, 0, result.output.stdout + result.output.stderr);
  assert.equal(result.output.stdout, 'A-1=2\nRATE-1.1=7\n', 'the module tier answered the quantity the order booked');
  const composed = validateModuleTierWorldEvidence(result.evidence, moduleAdapterRegistry(), { networkPlan, networkInventory: network.inventory, storageWorld: world });
  assert.deepEqual(composed.receipts.map(receipt => receipt.tier).sort(), ['module', 'network', 'process', 'storage']);
  assert.deepEqual(composed.module.receipt.cuts.map(cut => [cut.installed, cut.calls, cut.unused, cut.unexpected]), [[true, 1, [], []]]);
  // The process plan cuts no clock or random source, so the reads the program's TLS and driver make stay named gaps of the process tier.
  assert.deepEqual([...new Set(composed.gaps.map(gap => `${gap.tier}:${gap.code}`))].sort(), ['process:uncontrolled-clock', 'process:uncontrolled-random']);
  assert.deepEqual(networkCutOutcomes(composed.network, Date.now()).cuts.map(cut => [cut.authority, cut.satisfied]), [['api.rates.example.com:443', true]]);
  assert.deepEqual(storageCutOutcomes(composed.storage, Date.now()).cuts.map(cut => [cut.engine, cut.fidelity.label, cut.satisfied]), [['postgres', 'calibrated', true]]);
});

test('a Python program runs in one world of module, process and storage tiers, with a call beyond its entry file cut', { skip: !enabled || !selected.has('python-postgres-module'), timeout: 3_600_000 }, async () => {
  const source = repository('python-postgres-module');
  const entry = 'orders/__main__.py';
  const adapter = createRepositoryRuntimeAssuranceAdapter({ backend: new DockerBackend({ timeoutMs: 1_800_000 }), allowBuildNetwork: true, timeoutMs: 300_000, memoryMiB: 1024, cpus: 2 });
  const storage = storageWorldDiscovery({ source, entryPath: entry, repositoryName: source.repositoryId });
  const { offers, world } = storagePlan(storage, { postgres: { dataset: sql([{ name: 'orders', rows: [{ sku: 'A-1', quantity: 2 }] }]) } });
  const plan = processPlan(processWorldDiscovery(source, { entryPath: entry }), ['P-9'], new Set(offers.flatMap(offer => offer.binding.env)));
  const module = discoverRepositoryModuleTierBoundaries({ source, entryPath: entry });
  const quantity = module.inventory.candidates.find(candidate => candidate.coordinate.importer === 'orders/booking.py' && candidate.coordinate.exportName === 'quantity' && candidate.completeness === 'exact');
  assert.ok(quantity, 'discovery proves the pricing call in orders/booking.py');
  const modulePlan = { kind: 'WorldsWorldPlan', version: 1, inventoryDigest: module.inventory.digest, inputs: emptyInputs, networkModels: [], clock: null, randomSeed: null,
    cuts: [{ candidateId: quantity.id, operations: ['$call'], capabilities: ['respond'], controlId: 'pricing' }],
    controls: { schemaVersion: 1, ports: [{ id: 'pricing', kind: 'boundary', operations: { $call: { mode: 'sync', outcomes: [{ kind: 'return', value: 7, committed: true, ticks: 0 }] } } }] } };
  const result = await adapter.execute({ source, node: { id: 'execute', role: 'trigger', code: 'executed', fidelity: 'real' }, signal: AbortSignal.timeout(3_500_000),
    input: { scriptPath: entry, world: plan, storageWorld: world, moduleTier: modulePlan } });
  assert.equal(result.output.exitCode, 0, result.output.stdout + result.output.stderr);
  assert.equal(result.output.stdout, 'A-1=2\nP-9=7\n', 'the module tier answered the quantity the order booked');
  const composed = validateModuleTierWorldEvidence(result.evidence, moduleAdapterRegistry(), { storageWorld: world });
  assert.deepEqual(composed.receipts.map(receipt => receipt.tier).sort(), ['module', 'process', 'storage']);
  assert.deepEqual(composed.module.receipt.cuts.map(cut => [cut.mechanism, cut.installed, cut.calls, cut.unused, cut.unexpected]), [['module-loader', true, 1, [], []]]);
  assert.deepEqual(storageCutOutcomes(composed.storage, Date.now()).cuts.map(cut => [cut.engine, cut.fidelity.label, cut.satisfied]), [['postgres', 'calibrated', true]]);
});
