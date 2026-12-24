import {fileURLToPath} from 'node:url';
// End-to-end service worlds on a real Docker engine. Each language's HTTP
// service reads an env value, the wall clock and randomness, and calls an
// outside rates API in one route. The proof runs two requests in a service
// world: the process tier supplies the env value and cuts the clock (frozen,
// moved to each request's instant) and the randomness (seeded); the network
// tier answers the rates API from a state machine. The request sequence runs
// against two fresh instances, which must agree.
//
// Opt-in: WORLDS_SERVICE_WORLD_E2E=1 (optionally
// WORLDS_SERVICE_WORLD_LANGUAGES=node,python,...). Needs Docker and
// network access to pull base images and dependencies.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {validateServiceWorldExecution} from '@thewrkr/worlds-contracts/service-world';
import {networkCutOutcomes} from '@thewrkr/worlds-contracts/network-world';
import {cutFidelity} from '@thewrkr/worlds-contracts/world-fidelity';
import {createRepositoryServiceAssuranceAdapter} from '@thewrkr/worlds-intake/repository/repository-assurance-adapter';
import {processWorldDiscovery} from '@thewrkr/worlds-intake/core/process-boundary-discovery';
import {discoverNetworkBoundaryInventory} from '@thewrkr/worlds-intake/network/network-boundary-discovery';
import {DockerBackend} from '@thewrkr/worlds-worker/container/oci';
import {ratesContract} from '../../worlds-boundary/test/fixtures/network-world.mjs';

const enabled = process.env.WORLDS_SERVICE_WORLD_E2E === '1';
const fixtures = fileURLToPath(new URL('./fixtures/service-world/', import.meta.url));
// The repository's own Dockerfile builds every service except the generated Go runtime.
const services = {
  node: {entry: 'server.js', runtimeId: 'container:Dockerfile'},
  python: {entry: 'app.py', runtimeId: 'container:Dockerfile'},
  go: {entry: 'main.go', entrypointPath: 'main.go'},
  'go-dockerfile': {entry: 'main.go', runtimeId: 'container:Dockerfile'},
  java: {entry: 'src/main/java/demo/Application.java', runtimeId: 'container:Dockerfile'},
  dotnet: {entry: 'Program.cs', runtimeId: 'container:Dockerfile'},
  ruby: {entry: 'app.rb', runtimeId: 'container:Dockerfile'},
  php: {entry: 'index.php', runtimeId: 'container:Dockerfile'},
  rust: {entry: 'src/main.rs', runtimeId: 'container:Dockerfile'},
};
const selected = new Set((process.env.WORLDS_SERVICE_WORLD_LANGUAGES ?? Object.keys(services).join(',')).split(',').filter(Boolean));
const KEYS = {'grpc-replay-checkpoint': randomBytes(32), 'opaque-tls-replay-checkpoint': randomBytes(32), 'domain-simulator-gateway': randomBytes(32)};
const start = '2024-01-01T00:00:00.000Z';
const requestClock = ['2024-03-01T09:00:00.000Z', '2024-03-01T10:30:00.000Z'];

function repository(language) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `pw-service-world-${language}-`));
  fs.cpSync(path.join(fixtures, language), directory, {recursive: true});
  // A fixed commit date gives the same revision every run, so a kept cache directory reuses its materialization.
  const date = '2024-01-01T00:00:00Z', git = (...args) => execFileSync('git', ['-C', directory, ...args], {encoding: 'utf8', env: {...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date}});
  git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'quote');
  const kept = process.env.WORLDS_SERVICE_WORLD_CACHE;
  const cacheDirectory = kept ? path.join(kept, language) : fs.mkdtempSync(path.join(os.tmpdir(), 'pw-service-world-cache-'));
  fs.mkdirSync(cacheDirectory, {recursive: true});
  return {repository: directory, revision: git('rev-parse', 'HEAD').trim(), repositoryId: `service-world-${language}`, cacheDirectory};
}

/** The worlds an author would propose from discovery: cut the env read, every clock and random read; answer the rates API. */
function worlds(source, entry, {random = true} = {}) {
  const process = processWorldDiscovery(source, {entryPath: entry});
  const exact = process.inventory.candidates.filter(candidate => candidate.completeness === 'exact' && Object.hasOwn(process.mechanisms, candidate.coordinate.kind));
  const env = exact.find(candidate => candidate.coordinate.kind === 'process' && candidate.coordinate.channel === 'env' && candidate.coordinate.name === 'GREETING');
  assert.ok(env, 'the GREETING read is a process boundary');
  const clocks = exact.filter(candidate => candidate.coordinate.kind === 'clock' && candidate.coordinate.source === 'wall');
  const randoms = exact.filter(candidate => candidate.coordinate.kind === 'random');
  assert.ok(clocks.length, 'the wall clock read is a process boundary');
  assert.ok(randoms.length, 'the random read is a process boundary');
  const cut = candidate => ({candidateId: candidate.id, operations: candidate.operations, capabilities: candidate.capabilities, controlId: null});
  const plan = {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: process.inventory.digest, inputs: {arguments: [], argv: [], env: {GREETING: 'hello'}, stdin: null, files: []},
    cuts: [cut(env), ...clocks.map(cut), ...(random ? randoms.map(cut) : [])], controls: null, networkModels: [], clock: {start, stepMs: 0}, randomSeed: random ? 42 : null};
  const inventory = discoverNetworkBoundaryInventory({repository: source.repository, revision: source.revision, entry: {path: entry, symbol: null}, repositoryName: source.repositoryId});
  const rates = inventory.candidates.find(candidate => candidate.coordinate.authority === 'api.rates.example.com:443');
  assert.ok(rates, 'the rates API is a network boundary');
  const contract = ratesContract({name: `quote-${source.repositoryId}`});
  const networkPlan = {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: {arguments: [], argv: [], env: {}, stdin: null, files: []},
    cuts: [{candidateId: rates.id, operations: ['/v1/rates'], capabilities: ['respond'], controlId: 'rates'}], controls: null, networkModels: [{id: 'rates', kind: 'state-machine', reference: contract.digest}], clock: null, randomSeed: null};
  return {process, processWorld: {plan, requestClock}, networkWorld: {inventory, plan: networkPlan, stateMachines: {[contract.digest]: contract}}};
}

const adapter = () => createRepositoryServiceAssuranceAdapter({backend: new DockerBackend({timeoutMs: 1_500_000}), allowBuildNetwork: true, timeoutMs: 120_000, memoryMiB: 1536, cpus: 2,
  networkWorld: {checkpointDirectory: fs.mkdtempSync(path.join(os.tmpdir(), 'pw-service-world-checkpoints-')), secretStore: {admissionKey: purpose => Buffer.from(KEYS[purpose])}}});
const request = (source, entry, runtimeId, world, entrypointPath) => ({revision: source.revision, sourcePath: entry, ...(entrypointPath ? {entrypointPath} : {}), ...(runtimeId ? {runtimeId} : {}), method: 'GET', path: '/quote', headers: {},
  workflow: [{method: 'GET', path: '/quote', headers: {}}, {method: 'GET', path: '/quote', headers: {}}], processWorld: world.processWorld, networkWorld: world.networkWorld});

for (const [language, {entry, runtimeId, entrypointPath}] of Object.entries(services)) {
  test(`a ${language} HTTP service runs in a service world: env, frozen clock moved per request, seeded randomness, an answered outside API, two agreeing instances`, {skip: !enabled || !selected.has(language), timeout: 3_600_000}, async () => {
    const source = repository(language);
    const world = worlds(source, entry);
    const result = await adapter().execute({source, signal: AbortSignal.timeout(3_500_000), input: request(source, entry, runtimeId, world, entrypointPath)});
    assert.equal(result.status, 'passed');
    const steps = result.output.steps.map(step => step.body);
    assert.deepEqual(result.output.steps.map(step => step.status), [200, 200], JSON.stringify(result.output));
    for (const [index, body] of steps.entries()) {
      assert.equal(body.greeting, 'hello', 'the env value comes from its cut');
      assert.equal(body.quote, 110, 'the rates API is answered by the world');
      // The clock is frozen at each request's instant (Rust reports epoch milliseconds).
      const at = new Date(body.at).toISOString();
      assert.equal(at, requestClock[index], `request ${index} reads the instant its schedule moved the clock to`);
      assert.match(String(body.id), /^[0-9a-f-]{16,36}$/u);
    }
    assert.notEqual(steps[0].id, steps[1].id, 'the seeded random stream continues across requests');
    const verified = validateServiceWorldExecution(result.evidence, {networkPlan: world.networkWorld.plan, networkInventory: world.networkWorld.inventory});
    assert.deepEqual(verified.receipts.map(receipt => receipt.tier), ['process', 'network']);
    assert.equal(verified.instances.length, 2);
    for (const cut of verified.process.receipt.cuts) assert.equal(cut.installed, true, `cut ${cut.candidateId} (${cut.mechanism}) is installed`);
    const coordinate = cut => world.process.inventory.candidates.find(candidate => candidate.id === cut.candidateId).coordinate;
    const clockCuts = verified.process.receipt.cuts.filter(cut => coordinate(cut).kind === 'clock');
    assert.ok(clockCuts.every(cut => cut.calls > 0), 'the wall clock reads were answered by the cut');
    assert.ok(verified.segments.slice(1).every(segment => segment.wallAnswers > 0), 'each request read the controlled clock');
    assert.deepEqual(verified.segments.map(segment => segment.clock), [null, ...requestClock]);
    assert.ok(verified.process.receipt.cuts.filter(cut => coordinate(cut).kind === 'random').every(cut => cut.calls > 0), 'the random reads were answered by the seeded stream');
    assert.ok(!verified.gaps.some(gap => gap.code === 'uncontrolled-clock' || gap.code === 'uncontrolled-random'), JSON.stringify(verified.gaps));
    assert.deepEqual(networkCutOutcomes(verified.network, Date.now()).cuts.map(cut => [cut.authority, cut.satisfied, cut.calls]), [['api.rates.example.com:443', true, 2]], 'each request called the rates API once');
    const env = verified.process.receipt.cuts.find(cut => coordinate(cut).kind === 'process');
    assert.equal(cutFidelity(env, Date.now()).label, 'simulated');
  });
}

test('a service world whose randomness is not cut is refused as nondeterministic, naming the differing response fields', {skip: !enabled || !selected.has('python'), timeout: 3_600_000}, async () => {
  const source = repository('python');
  const world = worlds(source, 'app.py', {random: false});
  await assert.rejects(adapter().execute({source, signal: AbortSignal.timeout(3_500_000), input: request(source, 'app.py', 'container:Dockerfile', world)}), error => {
    assert.equal(error.code, 'SERVICE_WORLD_NONDETERMINISTIC', error.message);
    assert.ok(error.details.differences.includes('output.steps[0].body.id'), error.details.differences.join(', '));
    assert.ok(!error.details.differences.some(field => field.endsWith('.at') || field.endsWith('.greeting')), 'the cut clock and env agree');
    return true;
  });
});

test('a node HTTP service runs in a service world with a storage tier: each instance gets a fresh seeded redis, and their responses and served commands agree', {skip: !enabled || !selected.has('node-redis'), timeout: 3_600_000}, async () => {
  const {storageWorldDiscovery} = await import('@thewrkr/worlds-worker/storage/storage-world');
  const {storageCutOutcomes, validateStorageWorldEvidence} = await import('@thewrkr/worlds-contracts/storage-world');
  const source = repository('node-redis');
  const storage = storageWorldDiscovery({source, entryPath: 'server.js', repositoryName: source.repositoryId});
  const offer = storage.engines.find(item => item.engine === 'redis');
  assert.ok(offer, 'discovery offers the redis the service binds through REDIS_URL');
  const storageWorld = {inventory: storage.inventory, datasets: {[offer.candidateId]: {kind: 'redis-keys', keys: [{key: 'greeting', type: 'string', value: 'hello from the seed'}]}},
    plan: {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: storage.inventory.digest, inputs: {arguments: [], argv: [], env: {}, stdin: null, files: []}, controls: null, networkModels: [], clock: null, randomSeed: null,
      cuts: [{candidateId: offer.candidateId, operations: ['*'], capabilities: ['observe', 'seed'], controlId: null}]}};
  const process = processWorldDiscovery(source, {entryPath: 'server.js'});
  const exact = process.inventory.candidates.filter(candidate => candidate.completeness === 'exact' && Object.hasOwn(process.mechanisms, candidate.coordinate.kind));
  const cut = candidate => ({candidateId: candidate.id, operations: candidate.operations, capabilities: candidate.capabilities, controlId: null});
  const env = exact.find(candidate => candidate.coordinate.channel === 'env' && candidate.coordinate.name === 'GREETING');
  const plan = {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: process.inventory.digest, inputs: {arguments: [], argv: [], env: {GREETING: 'hello'}, stdin: null, files: []},
    cuts: [cut(env), ...exact.filter(candidate => ['clock', 'random'].includes(candidate.coordinate.kind) && candidate.coordinate.source !== 'monotonic').map(cut)], controls: null, networkModels: [], clock: {start, stepMs: 0}, randomSeed: 42};
  const result = await adapter().execute({source, signal: AbortSignal.timeout(3_500_000), input: {revision: source.revision, sourcePath: 'server.js', runtimeId: 'container:Dockerfile', method: 'GET', path: '/visit', headers: {},
    workflow: [{method: 'GET', path: '/visit', headers: {}}, {method: 'GET', path: '/visit', headers: {}}], processWorld: {plan, requestClock}, storageWorld}});
  const steps = result.output.steps.map(step => step.body);
  assert.deepEqual(steps.map(body => [body.greeting, body.cached, body.visits, body.at, body.cacheAt]), [['hello', 'hello from the seed', 1, requestClock[0], requestClock[0]], ['hello', 'hello from the seed', 2, requestClock[1], requestClock[1]]],
    'redis TIME reads the instant each request moved the world clock to');
  const verified = validateServiceWorldExecution(result.evidence, {storageWorld});
  assert.deepEqual(verified.receipts.map(receipt => receipt.tier), ['process', 'storage']);
  for (const item of verified.process.receipt.cuts) assert.equal(item.installed, true);
  const outcomes = storageCutOutcomes(validateStorageWorldEvidence(result.evidence.storageWorld, storageWorld), Date.now());
  assert.ok(outcomes.cuts.every(item => item.satisfied && item.calls > 0), JSON.stringify(outcomes.cuts.map(item => item.reasons)));
  assert.deepEqual(outcomes.cuts.map(item => [item.clock?.mechanism, item.clock?.instants, item.clock?.installed]), [['engine-preload-guest', [start, ...requestClock], true]]);
  assert.ok(!outcomes.gaps.some(gap => gap.code === 'storage-engine-clock-uncut'), JSON.stringify(outcomes.gaps));
});

/** Two outcomes per operation: each of the two requests calls it once. */
const twice = (value, mode = 'sync', ticks = 0) => ({mode, outcomes: [0, 1].map(() => ({kind: 'return', value, committed: true, ticks: mode === 'sync' ? 0 : ticks}))});
function modulePlan(inventory, cuts) {
  return {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: {arguments: [], argv: [], env: {}, stdin: null, files: []},
    cuts: cuts.map((cut, index) => {
      const candidate = inventory.candidates.find(item => item.completeness === 'exact' && item.coordinate.exportName === cut.exportName && (!cut.importer || item.coordinate.importer.endsWith(cut.importer)));
      assert.ok(candidate, `${cut.exportName} is an exact module boundary`);
      return {candidateId: candidate.id, operations: Object.keys(cut.operations).sort(), capabilities: ['respond'], controlId: `cut-${index + 1}`};
    }),
    controls: {schemaVersion: 1, ports: cuts.map((cut, index) => ({id: `cut-${index + 1}`, kind: 'boundary', operations: cut.operations}))}, networkModels: [], clock: null, randomSeed: null};
}
const fourTier = {
  'gin-world': {sourcePath: 'main.go', entrypointPath: 'main.go', mechanism: 'build-overlay', request: {method: 'POST', path: '/orders/sku-1?quantity=3'},
    cuts: [{exportName: 'Price', operations: {Price: twice({total: 4500, currency: 'EUR'})}}, {exportName: 'Processor', operations: {Charge: twice('ch_gin_service')}}],
    read: body => ({charge: body.charge, total: body.total, greeting: body.greeting, at: body.at, id: body.id, quote: body.quote, visits: body.visits})},
  'fastapi-world': {sourcePath: 'shop/__main__.py', runtimeId: 'container:Dockerfile', mechanism: null, request: {method: 'POST', path: '/orders?sku=sku-1&quantity=3'},
    cuts: [{importer: 'shop/billing.py', exportName: 'gateway', operations: {charge: twice({id: 'ch_fastapi', status: 'succeeded'}, 'async', 1)}}],
    read: body => ({charge: body.charge, greeting: body.greeting, at: body.at, id: body.id, quote: body.quote, visits: body.visits})},
  'sinatra-world': {sourcePath: 'app.rb', runtimeId: 'container:Dockerfile', mechanism: 'module-loader', request: {method: 'POST', path: '/orders?sku=sku-1&quantity=3'},
    cuts: [{importer: 'lib/checkout.rb', exportName: 'Payments::Gateway', operations: {charge: twice({id: 'ch_sinatra', status: 'succeeded'})}}],
    read: body => ({charge: body.charge, greeting: body.greeting, at: body.at, id: body.id, quote: body.quote, visits: body.visits})},
  // PHP's built-in server in router mode: the module tier's php launcher starts it with the world's router.
  'symfony-world': {sourcePath: 'router.php', runtimeId: 'container:Dockerfile', mechanism: 'module-loader', request: {method: 'POST', path: '/orders?sku=sku-1&quantity=3'},
    cuts: [{importer: 'src/Http/Checkout.php', exportName: 'Gateway', operations: {charge: twice({id: 'ch_symfony', status: 'succeeded'})}}],
    read: body => ({charge: body.charge, greeting: body.greeting, at: body.at, id: body.id, quote: body.quote, visits: body.visits})},
  // ASP.NET Core: an injected gateway (replaced in DI) and a static helper (redirected at its call site).
  'aspnet-world': {sourcePath: 'Program.cs', mechanism: 'startup-hook', request: {method: 'POST', path: '/orders/order-7/pay'}, charge: 'ch_aspnet_service',
    cuts: [{exportName: 'IPaymentGateway', operations: {ChargeAsync: twice({id: 'ch_aspnet_service', status: 'succeeded', cents: 1250}, 'async', 1)}}, {exportName: 'Fees', operations: {For: twice(7)}}],
    read: body => ({charge: body.charge, fee: body.fee, greeting: body.greeting, at: body.at, id: body.id, quote: body.quote, visits: body.visits})},
  // axum: an async free function and a trait method through dyn, from the workspace's payments crate.
  'axum-world': {sourcePath: 'src/main.rs', mechanism: 'cargo-patch', request: {method: 'POST', path: '/orders/sku-1'}, charge: 'ch_axum_service',
    cuts: [{exportName: 'quote', operations: {quote: twice(1234, 'async', 2)}}, {exportName: 'PaymentGateway', operations: {charge: twice({id: 'ch_axum_service', cents: 1234})}}],
    read: body => ({charge: body.charge, total: body.total, greeting: body.greeting, at: body.at, id: body.id, quote: body.quote, visits: body.visits})},
  'spring-world': {sourcePath: 'src/main/java/com/acme/shop/CheckoutController.java', runtimeId: 'container:Dockerfile', mechanism: 'bytecode-redirect', request: {method: 'GET', path: '/orders/order-7/checkout'},
    cuts: [{importer: 'shop/CheckoutService.java', exportName: 'PaymentGateway', operations: {charge: twice({id: 'ch_7', status: 'authorized', cents: 1200}), capture: twice({id: 'ch_7', status: 'captured', cents: 1200}, 'async', 1)}},
      {importer: 'shop/CheckoutService.java', exportName: 'AuditLog', operations: {append: twice('audit-1')}}],
    read: body => { const text = String(body).trim(); const field = name => new RegExp(`${name}=(\\S+)`, 'u').exec(text)?.[1];
      return {charge: text.startsWith('captured 1200 audit-1') ? 'ch_7' : text, total: 1200, greeting: field('greeting'), at: field('at'), id: field('id'), quote: Number(field('quote')), visits: Number(field('visits'))}; }},
};
for (const [fixture, service] of Object.entries(fourTier)) {
  test(`a ${fixture} service runs module, process, network and storage tiers in one service world, and two instances agree`, {skip: !enabled || !selected.has(fixture), timeout: 7_200_000}, async () => {
    const {storageWorldDiscovery} = await import('@thewrkr/worlds-worker/storage/storage-world');
    const {discoverRepositoryModuleTierBoundaries} = await import('@thewrkr/worlds-intake/module/module-tier-discovery');
    const {moduleAdapterRegistry} = await import('@thewrkr/worlds-intake/module/module-world-discovery');
    const source = repository(fixture);
    const world = worlds(source, service.sourcePath);
    const storage = storageWorldDiscovery({source, entryPath: service.sourcePath, repositoryName: source.repositoryId});
    const offer = storage.engines.find(item => item.engine === 'redis');
    assert.ok(offer, 'discovery offers the redis the service reaches through REDIS_URL');
    const storageWorld = {inventory: storage.inventory, datasets: {[offer.candidateId]: {kind: 'redis-keys', keys: [{key: 'visits', type: 'string', value: '41'}]}},
      plan: {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: storage.inventory.digest, inputs: {arguments: [], argv: [], env: {}, stdin: null, files: []}, controls: null, networkModels: [], clock: null, randomSeed: null,
        cuts: [{candidateId: offer.candidateId, operations: ['*'], capabilities: ['observe', 'seed'], controlId: null}]}};
    const {inventory: moduleInventory} = discoverRepositoryModuleTierBoundaries({source, entryPath: service.sourcePath});
    const result = await adapter().execute({source, signal: AbortSignal.timeout(7_000_000), input: {revision: source.revision, sourcePath: service.sourcePath, ...(service.entrypointPath ? {entrypointPath: service.entrypointPath} : {}), ...(service.runtimeId ? {runtimeId: service.runtimeId} : {}),
      method: service.request.method, path: service.request.path, headers: {}, body: null, workflow: [0, 1].map(() => ({method: service.request.method, path: service.request.path, headers: {}})),
      processWorld: world.processWorld, networkWorld: world.networkWorld, storageWorld, moduleTier: modulePlan(moduleInventory, service.cuts)}});
    assert.deepEqual(result.output.steps.map(step => step.status), [200, 200], JSON.stringify(result.output));
    const bodies = result.output.steps.map(step => service.read(step.body));
    for (const [index, body] of bodies.entries()) {
      assert.equal(body.greeting, 'hello');
      assert.equal(new Date(body.at).toISOString(), requestClock[index], 'the clock is moved to each request\'s instant');
      assert.equal(body.quote, 110, 'the rates API is answered by the network world');
      assert.equal(body.visits, 42 + index, 'each instance counts from the seeded 41');
      if (service.charge) assert.equal(body.charge, service.charge, 'the module tier answered the payment call');
    }
    assert.notEqual(bodies[0].id, bodies[1].id);
    const verified = validateServiceWorldExecution(result.evidence, {networkPlan: world.networkWorld.plan, networkInventory: world.networkWorld.inventory, storageWorld, moduleRegistry: moduleAdapterRegistry()});
    assert.deepEqual(verified.receipts.map(receipt => receipt.tier), ['process', 'module', 'network', 'storage']);
    assert.equal(verified.instances.length, 2);
    for (const cut of verified.process.receipt.cuts) assert.equal(cut.installed, true, `process cut ${cut.candidateId} (${cut.mechanism})`);
    for (const cut of verified.module.receipt.cuts) {
      if (service.mechanism) assert.equal(cut.mechanism, service.mechanism);
      assert.equal(cut.installed, true, `module cut ${cut.candidateId}: ${JSON.stringify(verified.module.guestAudit.refused)}`);
      assert.deepEqual([cut.unused, cut.unexpected], [[], []]);
    }
    assert.ok(!verified.gaps.some(gap => gap.tier === 'module'), JSON.stringify(verified.gaps));
  });
}
