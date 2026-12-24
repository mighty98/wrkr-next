import {fileURLToPath} from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {validateModuleTierWorldEvidence} from '@thewrkr/worlds-contracts/module-tier';
import {DockerBackend} from '@thewrkr/worlds-worker/container/oci';
import {createRepositoryRuntimeAssuranceAdapter} from '@thewrkr/worlds-intake/repository/repository-assurance-adapter';
import {processWorldDiscovery} from '@thewrkr/worlds-intake/core/process-boundary-discovery';
import {discoverRepositoryModuleTierBoundaries} from '@thewrkr/worlds-intake/module/module-tier-discovery';
import {moduleAdapterRegistry} from '@thewrkr/worlds-intake/module/module-world-discovery';

/**
 * Real JVM module worlds: a plain Java CLI, a Kotlin CLI, a Spring Boot
 * application (run as its one-shot command) and a CLI whose cut operation is
 * also called where discovery did not anchor it, each built by Maven from the
 * pinned fixture, run twice with the module agent and the process control
 * agent, and its module receipt re-derived from the guest's audit. Opt in
 * with WORLDS_MODULE_WORLD_E2E=1 (and WORLDS_MODULE_WORLD_LANGUAGES
 * including jvm); it needs Docker and network access for Maven.
 */
const enabled = process.env.WORLDS_MODULE_WORLD_E2E === '1' && new Set((process.env.WORLDS_MODULE_WORLD_LANGUAGES ?? 'jvm').split(',')).has('jvm');
const fixtures = fileURLToPath(new URL('../../worlds-intake/test/fixtures/module-world/jvm/', import.meta.url));

function repository(fixture) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `pw-module-jvm-${fixture}-`));
  fs.cpSync(path.join(fixtures, fixture), directory, {recursive: true});
  const git = (...args) => execFileSync('git', ['-C', directory, ...args], {encoding: 'utf8'});
  git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'fixture');
  // A fixed WORLDS_MODULE_WORLD_CACHE is reused across runs (agents and Maven builds are cached by content).
  const cacheDirectory = process.env.WORLDS_MODULE_WORLD_CACHE ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pw-module-jvm-cache-'));
  return {repository: directory, revision: git('rev-parse', 'HEAD').trim(), repositoryId: `fixture-jvm-${fixture}`, cacheDirectory};
}

/** The process tier: argv, stdout and exit cut, nothing else supplied. */
function processPlan(discovery, argv) {
  const {inventory} = discovery;
  const cuts = inventory.candidates.filter(candidate => candidate.completeness === 'exact' && candidate.coordinate.kind === 'process' && ['argv', 'stdout', 'exit'].includes(candidate.coordinate.channel))
    .map(candidate => ({candidateId: candidate.id, operations: candidate.operations, capabilities: candidate.capabilities, controlId: null}));
  return {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: {arguments: [], argv, env: {}, stdin: null, files: []}, cuts, controls: null, networkModels: [], clock: null, randomSeed: null};
}

/** The module tier: one port per cut, answering exactly the operations named. */
function modulePlan(inventory, ports) {
  const cuts = [], controlPorts = [];
  for (const [index, {importer, specifier, operations}] of ports.entries()) {
    const candidate = inventory.candidates.find(item => item.coordinate.importer.endsWith(importer) && item.coordinate.specifier === specifier);
    assert.ok(candidate, `${importer} -> ${specifier} is discovered`);
    assert.equal(candidate.completeness, 'exact');
    const id = `port-${index + 1}`;
    cuts.push({candidateId: candidate.id, operations: Object.keys(operations).sort(), capabilities: ['respond'], controlId: id});
    controlPorts.push({id, kind: 'boundary', operations});
  }
  return {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: {arguments: [], argv: [], env: {}, stdin: null, files: []}, cuts, controls: {schemaVersion: 1, ports: controlPorts}, networkModels: [], clock: null, randomSeed: null};
}
const returns = (...values) => ({mode: 'sync', outcomes: values.map(value => ({kind: 'return', value, committed: true, ticks: 0}))});
const resolves = (ticks, ...values) => ({mode: 'async', outcomes: values.map(value => ({kind: 'return', value, committed: true, ticks}))});

async function runWorld(fixture, entryPath, argv, ports) {
  const source = repository(fixture);
  const backend = new DockerBackend({timeoutMs: 1_500_000});
  const adapter = createRepositoryRuntimeAssuranceAdapter({backend, allowBuildNetwork: true, timeoutMs: 180_000, memoryMiB: 1536, cpus: 2});
  const processDiscovery = processWorldDiscovery(source, {entryPath});
  const moduleDiscovery = discoverRepositoryModuleTierBoundaries({source, entryPath});
  assert.deepEqual(moduleDiscovery.mechanisms, {module: 'bytecode-redirect'});
  const result = await adapter.execute({source, node: {id: 'execute', role: 'trigger', code: 'executed', fidelity: 'real'},
    input: {scriptPath: entryPath, world: processPlan(processDiscovery, argv), moduleTier: modulePlan(moduleDiscovery.inventory, ports)}, signal: AbortSignal.timeout(5_400_000)});
  const verified = validateModuleTierWorldEvidence(result.evidence, moduleAdapterRegistry());
  assert.equal(result.evidence.determinismRuns, 2, 'two identical runs agreed, module calls included');
  assert.equal(result.evidence.moduleTier.guestAudit.guest.mechanism, 'bytecode-redirect');
  for (const cut of verified.module.receipt.cuts) {
    assert.equal(cut.installed, true, `${cut.candidateId} installed`);
    assert.equal(cut.mechanism, 'bytecode-redirect');
    assert.deepEqual(cut.unexpected, [], `${cut.candidateId} saw no unexpected call`);
    assert.deepEqual(cut.unused, [], `${cut.candidateId} used every outcome`);
  }
  return {result, verified, audit: result.evidence.moduleTier.guestAudit};
}

test('a plain Java CLI runs with its payment gateway and ledger answered by the module world', {skip: !enabled, timeout: 6_000_000}, async () => {
  const {result, audit} = await runWorld('cli', 'src/main/java/com/acme/shop/Main.java', ['order-9'], [
    {importer: 'shop/Checkout.java', specifier: 'com.acme.pay.PaymentGateway', operations: {
      charge: {mode: 'sync', outcomes: [{kind: 'return', value: {id: 'ch_9', status: 'paid', cents: 1200}, committed: true, ticks: 0}, {kind: 'throw', error: 'card declined', ambiguity: 'clear-failure', ticks: 0}, {kind: 'return', value: {id: 'ch_3', status: 'paid', cents: 100}, committed: true, ticks: 0}]},
      refund: resolves(2, {id: 'rcpt-1', status: 'refunded', cents: 1200})}},
    {importer: 'shop/Checkout.java', specifier: 'com.acme.ledger.Ledger', operations: {record: returns('booked-1', 'booked-2')}},
  ]);
  assert.equal(result.output.exitCode, 0, result.output.stderr);
  assert.deepEqual(result.output.stdout.trim().split('\n'), ['paid booked-1', '[declined: card declined, paid booked-2]', 'refunded rcpt-1 refunded']);
  assert.doesNotMatch(result.output.stdout + result.output.stderr, /REAL /u, 'no call reached a real implementation');
  assert.deepEqual(audit.installed.map(item => item.method), ['call-site-redirect', 'call-site-redirect']);
  assert.deepEqual(audit.escapes, [], 'no call of a cut operation went around the world');
});

test('a Kotlin CLI runs with its gateway, object and top-level function answered by the module world', {skip: !enabled, timeout: 6_000_000}, async () => {
  const {result, audit} = await runWorld('kotlin', 'src/main/kotlin/com/acme/shop/Main.kt', ['order-5'], [
    {importer: 'shop/Checkout.kt', specifier: 'com.acme.pay.PaymentGateway', operations: {charge: returns({id: 'kt_5', status: 'paid', cents: 1250})}},
    {importer: 'shop/Checkout.kt', specifier: 'com.acme.pay.Ledger', operations: {record: returns('booked-kt')}},
    {importer: 'shop/Checkout.kt', specifier: 'com.acme.pay', operations: {fee: returns(50)}},
  ]);
  assert.equal(result.output.exitCode, 0, result.output.stderr);
  assert.equal(result.output.stdout.trim(), 'paid booked-kt');
  assert.deepEqual(audit.escapes, []);
});

test('a Spring Boot application runs its checkout with the injected gateway and audit log replaced by the module world', {skip: !enabled, timeout: 6_000_000}, async () => {
  const {result, audit} = await runWorld('spring', 'src/main/java/com/acme/shop/ShopApplication.java', ['--spring.main.web-application-type=none', '--checkout.order=order-7'], [
    {importer: 'shop/CheckoutService.java', specifier: 'com.acme.pay.PaymentGateway', operations: {
      charge: returns({id: 'ch_7', status: 'authorized', cents: 1200}), capture: resolves(1, {id: 'ch_7', status: 'captured', cents: 1200})}},
    {importer: 'shop/CheckoutService.java', specifier: 'com.acme.audit.AuditLog', operations: {append: returns('audit-1')}},
  ]);
  assert.equal(result.output.exitCode, 0, result.output.stderr);
  assert.equal(result.output.stdout.trim(), 'captured 1200 audit-1');
  assert.doesNotMatch(result.output.stdout + result.output.stderr, /REAL /u, 'the real gateway was never even constructed');
  assert.deepEqual(audit.installed.map(item => item.method), ['bean-override', 'bean-override']);
  assert.deepEqual(audit.escapes, [], 'calls the bean override answers are calls of the control');
});

test('a call of a cut operation discovery did not anchor runs the real code and is an uncontrolled escape of the receipt', {skip: !enabled, timeout: 6_000_000}, async () => {
  const {result, verified, audit} = await runWorld('escape', 'src/main/java/com/acme/shop/Main.java', ['order-1'], [
    {importer: 'shop/Checkout.java', specifier: 'com.acme.pay.PaymentGateway', operations: {charge: returns('paid order-1')}},
  ]);
  assert.equal(result.output.exitCode, 0, result.output.stderr);
  assert.deepEqual(result.output.stdout.trim().split('\n'), ['paid order-1', 'real order-2', 'real order-3', '[real order-4, real order-5]']);
  assert.match(result.output.stderr, /REAL STRIPE CHARGE for order-2/u, 'the call on another call\'s result reached the real gateway');
  assert.doesNotMatch(result.output.stderr, /REAL STRIPE CHARGE for order-1/u, 'the anchored call did not');
  const coordinate = verified.module.inventory.candidates.find(item => item.coordinate.importer.endsWith('shop/Checkout.java') && item.coordinate.specifier === 'com.acme.pay.PaymentGateway').coordinate;
  // Checkout.placeFresh (same file, not anchored), Reports.recharge (another class) and gateway::charge twice.
  assert.deepEqual(audit.escapes, [{coordinate, attempts: 4}]);
  assert.deepEqual(verified.module.receipt.escapes.map(escape => [escape.disposition, escape.attempts]), [['uncontrolled', 4]]);
  assert.deepEqual(verified.gaps.filter(gap => gap.tier === 'module'), [{tier: 'module', code: 'uncontrolled-module', coordinate, attempts: 4}]);
});
