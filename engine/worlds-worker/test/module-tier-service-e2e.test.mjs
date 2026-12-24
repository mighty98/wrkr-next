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
 * The module tier beyond one-shot CLIs, on a real Docker engine:
 * - attached to HTTP service sessions: a long-running gin, Spring Boot,
 *   ASP.NET Core and axum service, each built from its pinned fixture with its
 *   cuts installed, answers a real HTTP request while the module tier answers
 *   its proven calls; the receipt comes from the guest's audit at the end of
 *   the session;
 * - composed with a network world in one admission and one receipt set: a Go
 *   CLI whose rates call is answered by a network stand-in, whose ledger call
 *   is a module cut, and whose telemetry call is refused.
 * Opt in with WORLDS_MODULE_WORLD_E2E=1 (WORLDS_MODULE_WORLD_LANGUAGES
 * selects go, jvm, dotnet, rust). Needs Docker and network access for images
 * and dependencies.
 */
const enabled = process.env.WORLDS_MODULE_WORLD_E2E === '1';
const selected = new Set((process.env.WORLDS_MODULE_WORLD_LANGUAGES ?? 'go,jvm,dotnet,rust').split(',').filter(Boolean));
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
/** One port per cut; `pick` selects the exact candidate. */
function modulePlan(inventory, cuts) {
  return {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: {arguments: [], argv: [], env: {}, stdin: null, files: []},
    cuts: cuts.map((cut, index) => {
      const candidate = inventory.candidates.find(item => item.completeness === 'exact' && item.coordinate.exportName === cut.exportName && (!cut.importer || item.coordinate.importer.endsWith(cut.importer)));
      assert.ok(candidate, `${cut.exportName} is an exact boundary`);
      return {candidateId: candidate.id, operations: Object.keys(cut.operations).sort(), capabilities: ['respond'], controlId: `cut-${index + 1}`};
    }),
    controls: {schemaVersion: 1, ports: cuts.map((cut, index) => ({id: `cut-${index + 1}`, kind: 'boundary', operations: cut.operations}))}, networkModels: [], clock: null, randomSeed: null};
}
const returns = (value, mode = 'sync', ticks = 0) => ({mode, outcomes: [{kind: 'return', value, committed: true, ticks: mode === 'sync' ? 0 : ticks}]});
function verify(result, mechanism) {
  const world = validateModuleTierWorldEvidence(result.evidence, moduleAdapterRegistry(), result.networkInput ?? {});
  for (const cut of world.module.receipt.cuts) {
    assert.equal(cut.mechanism, mechanism);
    assert.equal(cut.installed, true, `${cut.candidateId} installed: ${JSON.stringify(world.module.guestAudit.refused)}`);
    assert.deepEqual([cut.unused, cut.unexpected], [[], []], cut.candidateId);
    assert.equal(cutFidelity(cut, Date.now()).label, 'simulated');
  }
  return world;
}

const services = [
  {language: 'go', fixture: 'gin', sourcePath: 'main.go', mechanism: 'build-overlay', request: {method: 'POST', path: '/orders/sku-1?quantity=3', body: null},
    cuts: [{exportName: 'Price', operations: {Price: returns({total: 4500, currency: 'EUR'})}}, {exportName: 'Processor', operations: {Charge: returns('ch_gin_service')}}],
    expected: body => assert.deepEqual(body, {charge: 'ch_gin_service', currency: 'EUR', total: 4500})},
  {language: 'jvm', fixture: 'spring', sourcePath: 'src/main/java/com/acme/shop/CheckoutController.java', mechanism: 'bytecode-redirect', request: {method: 'GET', path: '/orders/order-7/checkout', body: null},
    cuts: [{importer: 'shop/CheckoutService.java', exportName: 'PaymentGateway', operations: {charge: returns({id: 'ch_7', status: 'authorized', cents: 1200}), capture: returns({id: 'ch_7', status: 'captured', cents: 1200}, 'async', 1)}},
      {importer: 'shop/CheckoutService.java', exportName: 'AuditLog', operations: {append: returns('audit-1')}}],
    expected: body => assert.equal(String(body).trim(), 'captured 1200 audit-1')},
  {language: 'dotnet', fixture: 'web', sourcePath: 'Program.cs', mechanism: 'startup-hook', request: {method: 'POST', path: '/orders/order-7/pay', body: null},
    cuts: [{exportName: 'IPaymentGateway', operations: {ChargeAsync: returns({id: 'ch_web_service', status: 'succeeded', cents: 1250}, 'async', 1)}}, {exportName: 'Fees', operations: {For: returns(7)}}],
    expected: body => assert.deepEqual(body, {order: 'order-7', receipt: 'ch_web_service', status: 'succeeded', fee: 7})},
  {language: 'rust', fixture: 'axum', sourcePath: 'src/main.rs', mechanism: 'cargo-patch', request: {method: 'POST', path: '/checkout', body: {cents: 500, token: 'tok_visa'}},
    cuts: [{exportName: 'quote', operations: {quote: returns(1234, 'async', 2)}}, {exportName: 'PaymentGateway', operations: {charge: returns({id: 'ch_axum_service', cents: 1234})}}],
    expected: body => assert.deepEqual(body, {total: 1234, charge: {id: 'ch_axum_service', cents: 1234, captured: false}, error: null})},
];

for (const service of services) {
  test(`a long-running ${service.fixture} service answers an HTTP request with its proven calls replaced by the module tier`, {skip: !enabled || !selected.has(service.language), timeout: 7_200_000}, async () => {
    const source = repository(service.language, service.fixture);
    const backend = new DockerBackend({timeoutMs: 3_000_000});
    const {inventory} = discoverRepositoryModuleTierBoundaries({source, entryPath: service.sourcePath});
    const adapter = createRepositoryServiceAssuranceAdapter({backend, allowBuildNetwork: true, timeoutMs: 120_000, memoryMiB: 1536, cpus: 2});
    const result = await adapter.execute({source, signal: AbortSignal.timeout(7_000_000), input: {revision: source.revision, sourcePath: service.sourcePath, method: service.request.method, path: service.request.path, headers: {},
      body: service.request.body, moduleTier: modulePlan(inventory, service.cuts)}});
    assert.equal(result.status, 'passed');
    assert.equal(result.output.status, 200, JSON.stringify(result.output));
    service.expected(result.output.body);
    const world = verify(result, service.mechanism);
    assert.deepEqual(world.admission.body.tiers.map(tier => tier.tier), ['module'], 'a service session has no process world');
    // One call per answered operation: the receipt counts each cut's calls across its operations.
    assert.deepEqual(world.module.receipt.cuts.map(cut => cut.calls).sort(), service.cuts.map(cut => Object.keys(cut.operations).length).sort());
  });
}

test('a Go CLI runs its module tier together with a network world: one admission and one receipt set over the process, network and module tiers', {skip: !enabled || !selected.has('go'), timeout: 7_200_000}, async () => {
  const source = repository('go', 'rates');
  const backend = new DockerBackend({timeoutMs: 3_000_000});
  const networkCapabilities = {checkpointDirectory: fs.mkdtempSync(path.join(os.tmpdir(), 'pw-tier-checkpoints-')), secretStore};
  const adapter = createRepositoryRuntimeAssuranceAdapter({backend, allowBuildNetwork: true, timeoutMs: 120_000, memoryMiB: 1024, cpus: 2, networkWorld: networkCapabilities});
  const process = processWorldDiscovery(source, {entryPath: 'main.go'});
  const network = networkWorldDiscovery({capabilities: networkCapabilities, inventory: discoverNetworkBoundaryInventory({repository: source.repository, revision: source.revision, entry: {path: 'main.go', symbol: null}, repositoryName: source.repositoryId})});
  const {inventory} = discoverRepositoryModuleTierBoundaries({source, entryPath: 'main.go'});
  const processCuts = process.inventory.candidates.filter(candidate => candidate.completeness === 'exact' && candidate.coordinate.kind === 'process' && ['argv', 'stdout', 'exit'].includes(candidate.coordinate.channel))
    .map(candidate => ({candidateId: candidate.id, operations: candidate.operations, capabilities: candidate.capabilities, controlId: null}));
  const processPlan = {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: process.inventory.digest, inputs: {arguments: [], argv: ['GBP'], env: {}, stdin: null, files: []}, cuts: processCuts, controls: null, networkModels: [], clock: null, randomSeed: null};
  const rates = network.standIns.find(offer => offer.authority === 'api.rates.example.com:443');
  assert.ok(rates?.stateMachine);
  const contract = ratesContract({name: 'rates-tier'});
  const networkPlan = {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: network.inventory.digest, inputs: {arguments: [], argv: [], env: {}, stdin: null, files: []},
    cuts: [{candidateId: rates.candidateId, operations: ['/v1/rates'], capabilities: ['observe', 'respond'], controlId: 'rates'}], controls: null,
    networkModels: [{id: 'rates', kind: 'state-machine', reference: contract.digest}], clock: null, randomSeed: null};
  const networkInput = {inventory: network.inventory, plan: networkPlan, stateMachines: {[contract.digest]: contract}};
  const result = await adapter.execute({source, node: {id: 'execute', role: 'trigger', code: 'executed', fidelity: 'real'}, signal: AbortSignal.timeout(7_000_000),
    input: {scriptPath: 'main.go', world: processPlan, networkWorld: networkInput, moduleTier: modulePlan(inventory, [{exportName: 'Record', operations: {Record: returns('entry-42')}}])}});
  assert.equal(result.output.exitCode, 0, result.output.stdout + result.output.stderr);
  assert.equal(result.output.stdout, 'quote=GBP:1.1 entry=entry-42\ntelemetry=refused\n');
  assert.equal(result.evidence.determinismRuns, 2);
  const world = verify({...result, networkInput: {networkPlan, networkInventory: network.inventory}}, 'build-overlay');
  assert.deepEqual(world.admission.body.tiers.map(tier => tier.tier), ['module', 'network', 'process']);
  assert.deepEqual(world.receipts.map(receipt => receipt.tier), ['module', 'network', 'process']);
  assert.deepEqual(networkCutOutcomes(world.network, Date.now()).cuts.map(cut => [cut.authority, cut.satisfied, cut.calls]), [['api.rates.example.com:443', true, 1]]);
  assert.ok(world.gaps.some(gap => gap.tier === 'network' && gap.coordinate.authority === 'telemetry.vendor.example.io:443'), 'the refused call is a gap of the same receipt set');
  assert.deepEqual(world.module.receipt.cuts.map(cut => cut.calls), [1]);
});
