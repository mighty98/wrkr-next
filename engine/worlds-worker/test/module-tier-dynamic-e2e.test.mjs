import {fileURLToPath} from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {validateModuleTierWorldEvidence} from '@thewrkr/worlds-contracts/module-tier';
import {networkCutOutcomes} from '@thewrkr/worlds-contracts/network-world';
import {cutFidelity} from '@thewrkr/worlds-contracts/world-fidelity';
import {DockerBackend} from '@thewrkr/worlds-worker/container/oci';
import {networkWorldDiscovery} from '@thewrkr/worlds-worker/network/network-world';
import {createRepositoryRuntimeAssuranceAdapter, createRepositoryServiceAssuranceAdapter} from '@thewrkr/worlds-intake/repository/repository-assurance-adapter';
import {processWorldDiscovery} from '@thewrkr/worlds-intake/core/process-boundary-discovery';
import {discoverNetworkBoundaryInventory} from '@thewrkr/worlds-intake/network/network-boundary-discovery';
import {discoverRepositoryModuleTierBoundaries} from '@thewrkr/worlds-intake/module/module-tier-discovery';
import {moduleAdapterRegistry} from '@thewrkr/worlds-intake/module/module-world-discovery';
import {ratesContract} from '../../worlds-boundary/test/fixtures/network-world.mjs';

/**
 * The module tier of the dynamic languages on a real Docker engine, with each
 * cut made beyond the entry file (in a file the entry reaches only through
 * other repository files):
 * - Python, Ruby and PHP CLIs in process worlds, run twice;
 * - long-running FastAPI (uvicorn), Sinatra (WEBrick), Laravel (artisan serve) and Symfony
 *   HttpFoundation (php -S) services answering a real HTTP request;
 * - a Python CLI whose module tier is composed with a network world in one
 *   admission and one receipt set.
 * Opt in with WORLDS_MODULE_WORLD_E2E=1 (WORLDS_MODULE_WORLD_LANGUAGES
 * selects python, ruby, php). Needs Docker and network access for base
 * images and dependency installs.
 */
const enabled = process.env.WORLDS_MODULE_WORLD_E2E === '1';
const selected = new Set((process.env.WORLDS_MODULE_WORLD_LANGUAGES ?? 'python,ruby,php').split(',').filter(Boolean));
const fixtures = fileURLToPath(new URL('../../worlds-intake/test/fixtures/module-world/', import.meta.url));
const KEYS = {'grpc-replay-checkpoint': randomBytes(32), 'opaque-tls-replay-checkpoint': randomBytes(32), 'domain-simulator-gateway': randomBytes(32)};
const secretStore = {admissionKey: purpose => Buffer.from(KEYS[purpose])};

function repository(language, name) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `pw-tier-${language}-${name}-`));
  fs.cpSync(path.join(fixtures, language, name), directory, {recursive: true});
  const git = (...args) => execFileSync('git', ['-C', directory, ...args], {encoding: 'utf8'});
  git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'fixture');
  const cacheDirectory = process.env.WORLDS_MODULE_WORLD_CACHE ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pw-tier-cache-'));
  return {repository: directory, revision: git('rev-parse', 'HEAD').trim(), repositoryId: `fixture-${language}-${name}`, cacheDirectory};
}
function modulePlan(inventory, cuts) {
  return {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: {arguments: [], argv: [], env: {}, stdin: null, files: []},
    cuts: cuts.map((cut, index) => {
      const candidate = inventory.candidates.find(item => item.completeness === 'exact' && item.coordinate.exportName === cut.exportName && item.coordinate.importer === cut.importer);
      assert.ok(candidate, `${cut.exportName} in ${cut.importer} is an exact boundary`);
      return {candidateId: candidate.id, operations: Object.keys(cut.operations).sort(), capabilities: ['respond'], controlId: `cut-${index + 1}`};
    }),
    controls: {schemaVersion: 1, ports: cuts.map((cut, index) => ({id: `cut-${index + 1}`, kind: 'boundary', operations: cut.operations}))}, networkModels: [], clock: null, randomSeed: null};
}
function processPlan({inventory}, argv) {
  const cuts = inventory.candidates.filter(candidate => candidate.completeness === 'exact' && candidate.coordinate.kind === 'process' && ['argv', 'stdout', 'exit'].includes(candidate.coordinate.channel))
    .map(candidate => ({candidateId: candidate.id, operations: candidate.operations, capabilities: candidate.capabilities, controlId: null}));
  return {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: {arguments: [], argv, env: {}, stdin: null, files: []}, cuts, controls: null, networkModels: [], clock: null, randomSeed: null};
}
const returns = (value, mode = 'sync', ticks = 0) => ({mode, outcomes: [{kind: 'return', value, committed: true, ticks: mode === 'sync' ? 0 : ticks}]});
function verify(result, networkInput = {}) {
  const world = validateModuleTierWorldEvidence(result.evidence, moduleAdapterRegistry(), networkInput);
  for (const cut of world.module.receipt.cuts) {
    assert.equal(cut.mechanism, 'module-loader');
    assert.equal(cut.installed, true, `${cut.candidateId} installed: ${JSON.stringify(world.module.guestAudit.refused)}`);
    assert.deepEqual([cut.unused, cut.unexpected], [[], []], cut.candidateId);
    assert.equal(cutFidelity(cut, Date.now()).label, 'simulated');
  }
  return world;
}

const clis = [
  {language: 'python', entry: 'shop/__main__.py', importer: 'shop/orders.py', exportName: 'record'},
  {language: 'ruby', entry: 'app.rb', importer: 'lib/orders.rb', exportName: 'Ledger::Book'},
  {language: 'php', entry: 'orders.php', importer: 'src/Report/Closer.php', exportName: 'Book'},
];
for (const cli of clis) {
  test(`a ${cli.language} CLI runs with a call made beyond its entry file answered by the module tier`, {skip: !enabled || !selected.has(cli.language), timeout: 3_600_000}, async () => {
    const source = repository(cli.language, 'cli');
    const adapter = createRepositoryRuntimeAssuranceAdapter({backend: new DockerBackend({timeoutMs: 1_800_000}), allowBuildNetwork: true, timeoutMs: 120_000, memoryMiB: 1024, cpus: 2});
    const {inventory} = discoverRepositoryModuleTierBoundaries({source, entryPath: cli.entry});
    const operation = cli.language === 'python' ? '$call' : 'record';
    const result = await adapter.execute({source, node: {id: 'execute', role: 'trigger', code: 'executed', fidelity: 'real'}, signal: AbortSignal.timeout(3_500_000),
      input: {scriptPath: cli.entry, world: processPlan(processWorldDiscovery(source, {entryPath: cli.entry}), ['3']), moduleTier: modulePlan(inventory, [{importer: cli.importer, exportName: cli.exportName, operations: {[operation]: returns('entry-15')}}])}});
    assert.equal(result.output.stdout, 'closed 3 as entry-15\n', result.output.stderr);
    assert.equal(result.output.exitCode, 0);
    assert.equal(result.evidence.determinismRuns, 2);
    const world = verify(result);
    assert.deepEqual(world.module.receipt.cuts.map(cut => cut.calls), [1]);
    assert.deepEqual(world.admission.body.tiers.map(tier => tier.tier), ['module', 'process']);
  });
}

const services = [
  {language: 'python', fixture: 'fastapi', label: 'FastAPI (uvicorn)', sourcePath: 'shop/__main__.py', request: {method: 'POST', path: '/orders?sku=sku-1&quantity=3'},
    cut: {importer: 'shop/billing.py', exportName: 'gateway', operations: {charge: returns({id: 'ch_fastapi', status: 'succeeded'}, 'async', 1)}},
    expected: body => assert.deepEqual(body, {sku: 'sku-1', charge: 'ch_fastapi'}), status: 200},
  {language: 'ruby', fixture: 'sinatra', label: 'Sinatra (WEBrick)', sourcePath: 'app.rb', request: {method: 'POST', path: '/orders?quantity=3'},
    cut: {importer: 'lib/checkout.rb', exportName: 'Payments::Gateway', operations: {charge: returns({id: 'ch_sinatra', status: 'succeeded'})}},
    expected: body => assert.deepEqual(body, {charge: 'ch_sinatra', app: 'Sinatra::Application'}), status: 200},
  {language: 'php', fixture: 'web', label: 'Symfony HttpFoundation (php -S, document-root mode)', sourcePath: 'public/index.php', request: {method: 'POST', path: '/orders?quantity=3'},
    cut: {importer: 'src/Http/Checkout.php', exportName: 'Gateway', operations: {charge: returns({id: 'ch_symfony', status: 'succeeded'})}},
    expected: body => assert.deepEqual(body, {charge: 'ch_symfony', status: 'succeeded'}), status: 201},
  {language: 'php', fixture: 'laravel', label: 'Laravel (artisan serve, whose server runs a router script)', sourcePath: 'routes/api.php', request: {method: 'POST', path: '/orders?quantity=3'},
    cut: {importer: 'app/Http/Controllers/CheckoutController.php', exportName: 'Gateway', operations: {charge: returns({id: 'ch_laravel', status: 'succeeded'})}},
    expected: body => assert.deepEqual(body, {charge: 'ch_laravel', status: 'succeeded'}), status: 201},
];
for (const service of services) {
  test(`a long-running ${service.label} service answers an HTTP request with a call beyond its entry file answered by the module tier`, {skip: !enabled || !selected.has(service.language), timeout: 3_600_000}, async () => {
    const source = repository(service.language, service.fixture);
    const {inventory} = discoverRepositoryModuleTierBoundaries({source, entryPath: service.sourcePath});
    const adapter = createRepositoryServiceAssuranceAdapter({backend: new DockerBackend({timeoutMs: 1_800_000}), allowBuildNetwork: true, timeoutMs: 120_000, memoryMiB: 1024, cpus: 2});
    const result = await adapter.execute({source, signal: AbortSignal.timeout(3_500_000), input: {revision: source.revision, sourcePath: service.sourcePath, method: service.request.method, path: service.request.path, headers: {}, body: null,
      moduleTier: modulePlan(inventory, [service.cut])}});
    assert.equal(result.status, 'passed', JSON.stringify(result.output));
    assert.equal(result.output.status, service.status, JSON.stringify(result.output));
    service.expected(typeof result.output.body === 'string' ? JSON.parse(result.output.body) : result.output.body);
    const world = verify(result);
    assert.deepEqual(world.admission.body.tiers.map(tier => tier.tier), ['module'], 'a service session has no process world');
    assert.deepEqual(world.module.receipt.cuts.map(cut => cut.calls), [1]);
  });
}

test('a Python CLI runs its module tier together with a network world: one admission and one receipt set over the process, network and module tiers', {skip: !enabled || !selected.has('python'), timeout: 3_600_000}, async () => {
  const source = repository('python', 'rates');
  const networkCapabilities = {checkpointDirectory: fs.mkdtempSync(path.join(os.tmpdir(), 'pw-tier-checkpoints-')), secretStore};
  const adapter = createRepositoryRuntimeAssuranceAdapter({backend: new DockerBackend({timeoutMs: 1_800_000}), allowBuildNetwork: true, timeoutMs: 120_000, memoryMiB: 1024, cpus: 2, networkWorld: networkCapabilities});
  const entry = 'shop/__main__.py';
  const network = networkWorldDiscovery({capabilities: networkCapabilities, inventory: discoverNetworkBoundaryInventory({repository: source.repository, revision: source.revision, entry: {path: entry, symbol: null}, repositoryName: source.repositoryId})});
  const {inventory} = discoverRepositoryModuleTierBoundaries({source, entryPath: entry});
  const rates = network.standIns.find(offer => offer.authority === 'api.rates.example.com:443');
  assert.ok(rates?.stateMachine);
  const contract = ratesContract({name: 'rates-python-tier'});
  const networkPlan = {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: network.inventory.digest, inputs: {arguments: [], argv: [], env: {}, stdin: null, files: []},
    cuts: [{candidateId: rates.candidateId, operations: ['/v1/rates'], capabilities: ['observe', 'respond'], controlId: 'rates'}], controls: null,
    networkModels: [{id: 'rates', kind: 'state-machine', reference: contract.digest}], clock: null, randomSeed: null};
  const result = await adapter.execute({source, node: {id: 'execute', role: 'trigger', code: 'executed', fidelity: 'real'}, signal: AbortSignal.timeout(3_500_000),
    input: {scriptPath: entry, world: processPlan(processWorldDiscovery(source, {entryPath: entry}), ['GBP']), networkWorld: {inventory: network.inventory, plan: networkPlan, stateMachines: {[contract.digest]: contract}},
      moduleTier: modulePlan(inventory, [{importer: 'shop/booking.py', exportName: 'record', operations: {$call: returns('entry-42')}}])}});
  assert.equal(result.output.exitCode, 0, result.output.stdout + result.output.stderr);
  assert.equal(result.output.stdout, 'quote=GBP:1.1 entry=entry-42\ntelemetry=refused\n');
  const world = verify(result, {networkPlan, networkInventory: network.inventory});
  assert.deepEqual(world.admission.body.tiers.map(tier => tier.tier), ['module', 'network', 'process']);
  assert.deepEqual(world.receipts.map(receipt => receipt.tier), ['module', 'network', 'process']);
  assert.deepEqual(networkCutOutcomes(world.network, Date.now()).cuts.map(cut => [cut.authority, cut.satisfied, cut.calls]), [['api.rates.example.com:443', true, 1]]);
  assert.ok(world.gaps.some(gap => gap.tier === 'network' && gap.coordinate.authority === 'telemetry.vendor.example.io:443'));
  assert.deepEqual(world.module.receipt.cuts.map(cut => cut.calls), [1]);
});

test('a router-mode PHP built-in server with several workers answers a workflow from one shared control state', {skip: !enabled || !selected.has('php'), timeout: 3_600_000}, async t => {
  const source = repository('php', 'router');
  const {inventory} = discoverRepositoryModuleTierBoundaries({source, entryPath: 'router.php'});
  const adapter = createRepositoryServiceAssuranceAdapter({backend: new DockerBackend({timeoutMs: 1_800_000}), allowBuildNetwork: true, timeoutMs: 120_000, memoryMiB: 1024, cpus: 2});
  const charges = [1, 2, 3, 4].map(index => ({kind: 'return', value: {id: `ch_${index}`, status: 'succeeded'}, committed: true, ticks: 0}));
  const result = await adapter.execute({source, signal: AbortSignal.timeout(3_500_000), input: {revision: source.revision, sourcePath: 'router.php', method: 'POST', path: '/orders?quantity=3', headers: {}, body: null,
    workflow: [1, 2, 3, 4].map(() => ({method: 'POST', path: '/orders?quantity=3', headers: {}, body: null})),
    moduleTier: modulePlan(inventory, [{importer: 'src/Http/Checkout.php', exportName: 'Gateway', operations: {charge: {mode: 'sync', outcomes: charges}}}])}});
  assert.equal(result.status, 'passed', JSON.stringify(result.output));
  assert.ok(result.output.steps.every(step => typeof step.body !== 'string' || step.body.startsWith('{')), JSON.stringify(result.output.steps.map(step => step.body)));
  const bodies = result.output.steps.map(step => typeof step.body === 'string' ? JSON.parse(step.body) : step.body);
  assert.deepEqual(bodies.map(body => body.charge), ['ch_1', 'ch_2', 'ch_3', 'ch_4'], 'every worker took the next answer of one call sequence');
  const world = verify(result);
  assert.deepEqual(world.module.receipt.cuts.map(cut => cut.calls), [4]);
  assert.deepEqual(world.module.guestAudit.audit.events.map(event => event.callSequence), [...world.module.guestAudit.audit.events.map(event => event.callSequence)].sort((a, b) => a - b));
  t.diagnostic(`workers: ${[...new Set(bodies.map(body => body.worker))].length}`);
});

test('a FastAPI service served by three gunicorn workers answers a workflow from one shared control state', {skip: !enabled || !selected.has('python'), timeout: 3_600_000}, async t => {
  const source = repository('python', 'gunicorn');
  const {inventory} = discoverRepositoryModuleTierBoundaries({source, entryPath: 'shop/__main__.py'});
  const adapter = createRepositoryServiceAssuranceAdapter({backend: new DockerBackend({timeoutMs: 1_800_000}), allowBuildNetwork: true, timeoutMs: 120_000, memoryMiB: 1024, cpus: 2});
  const charges = [1, 2, 3, 4, 5, 6].map(index => ({kind: 'return', value: {id: `ch_${index}`, status: 'succeeded'}, committed: true, ticks: 0}));
  const request = {method: 'POST', path: '/orders?quantity=3', headers: {}, body: null};
  const result = await adapter.execute({source, signal: AbortSignal.timeout(3_500_000), input: {revision: source.revision, sourcePath: 'shop/__main__.py', ...request,
    workflow: charges.map(() => request), moduleTier: modulePlan(inventory, [{importer: 'shop/billing.py', exportName: 'gateway', operations: {charge: {mode: 'sync', outcomes: charges}}}])}});
  assert.equal(result.status, 'passed', JSON.stringify(result.output));
  const bodies = result.output.steps.map(step => typeof step.body === 'string' ? JSON.parse(step.body) : step.body);
  assert.deepEqual(bodies.map(body => body.charge), charges.map(charge => charge.value.id), 'every worker took the next answer of one call sequence');
  const world = verify(result);
  assert.deepEqual(world.module.receipt.cuts.map(cut => cut.calls), [charges.length]);
  t.diagnostic(`workers: ${new Set(bodies.map(body => body.worker)).size}`);
});

test('a Sinatra service served by two forked puma workers answers a workflow from one shared control state', {skip: !enabled || !selected.has('ruby'), timeout: 3_600_000}, async t => {
  const source = repository('ruby', 'puma');
  const {inventory} = discoverRepositoryModuleTierBoundaries({source, entryPath: 'app.rb'});
  const adapter = createRepositoryServiceAssuranceAdapter({backend: new DockerBackend({timeoutMs: 1_800_000}), allowBuildNetwork: true, timeoutMs: 120_000, memoryMiB: 1024, cpus: 2});
  const charges = [1, 2, 3, 4, 5, 6].map(index => ({kind: 'return', value: {id: `ch_${index}`, status: 'succeeded'}, committed: true, ticks: 0}));
  const request = {method: 'POST', path: '/orders?quantity=3', headers: {}, body: null};
  const result = await adapter.execute({source, signal: AbortSignal.timeout(3_500_000), input: {revision: source.revision, sourcePath: 'app.rb', ...request,
    workflow: charges.map(() => request), moduleTier: modulePlan(inventory, [{importer: 'lib/checkout.rb', exportName: 'Payments::Gateway', operations: {charge: {mode: 'sync', outcomes: charges}}}])}});
  assert.equal(result.status, 'passed', JSON.stringify(result.output));
  const bodies = result.output.steps.map(step => typeof step.body === 'string' ? JSON.parse(step.body) : step.body);
  assert.deepEqual(bodies.map(body => body.charge), charges.map(charge => charge.value.id), 'every worker took the next answer of one call sequence');
  const world = verify(result);
  assert.deepEqual(world.module.receipt.cuts.map(cut => cut.calls), [charges.length]);
  t.diagnostic(`workers: ${new Set(bodies.map(body => body.worker)).size}`);
});

test('a Ruby CLI cuts a constant of an installed gem, and the guest proves which gem defines it', {skip: !enabled || !selected.has('ruby'), timeout: 3_600_000}, async () => {
  const source = repository('ruby', 'gem');
  const adapter = createRepositoryRuntimeAssuranceAdapter({backend: new DockerBackend({timeoutMs: 1_800_000}), allowBuildNetwork: true, timeoutMs: 120_000, memoryMiB: 1024, cpus: 2});
  const {inventory} = discoverRepositoryModuleTierBoundaries({source, entryPath: 'app.rb'});
  const result = await adapter.execute({source, node: {id: 'execute', role: 'trigger', code: 'executed', fidelity: 'real'}, signal: AbortSignal.timeout(3_500_000),
    input: {scriptPath: 'app.rb', world: processPlan(processWorldDiscovery(source, {entryPath: 'app.rb'}), ['3']),
      moduleTier: modulePlan(inventory, [{importer: 'lib/billing.rb', exportName: 'Stripe::Charge', operations: {create: returns({id: 'ch_gem', status: 'succeeded'})}}])}});
  assert.equal(result.output.stdout, 'charged ch_gem for 3\n', result.output.stderr);
  const world = verify(result);
  assert.deepEqual(world.module.guestAudit.installed.map(item => item.provider), [{package: 'stripe', version: '13.5.0'}], 'the constant is defined inside the stripe gem the lock pins');
});
