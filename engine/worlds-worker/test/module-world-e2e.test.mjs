import {fileURLToPath} from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {validateModuleWorldEvidence} from '@thewrkr/worlds-contracts/module-world';
import {cutFidelity} from '@thewrkr/worlds-contracts/world-fidelity';
import {moduleAdapterRegistry, moduleWorldDiscovery} from '@thewrkr/worlds-intake/module/module-world-discovery';
import {createModuleWorldAssuranceAdapter} from '@thewrkr/worlds-intake/repository/repository-assurance-adapter';
import {DockerBackend} from '@thewrkr/worlds-worker/container/oci';

/**
 * Real module worlds for one plain fixture and one framework app per
 * language (FastAPI, Sinatra, Symfony): the repository is materialized into
 * its own image, the guest installs each cut at its proven binding, the
 * entry function runs twice, and the evidence is re-verified from the guest
 * report. Opt in with WORLDS_MODULE_WORLD_E2E=1 (optionally
 * WORLDS_MODULE_WORLD_CASES=python,ruby-sinatra,...); it needs Docker and
 * network access to install dependencies (pip, Bundler and Composer, each from
 * its committed lock). WORLDS_MODULE_WORLD_CACHE must be a directory Docker can mount.
 */
const enabled = process.env.WORLDS_MODULE_WORLD_E2E === '1';
const selected = new Set((process.env.WORLDS_MODULE_WORLD_CASES ?? 'python,python-fastapi,python-async,ruby,ruby-sinatra,ruby-async,php,php-symfony,php-amp,php-react').split(',').filter(Boolean));
const fixtures = fileURLToPath(new URL('./fixtures/module-world/', import.meta.url));
const cache = process.env.WORLDS_MODULE_WORLD_CACHE ?? os.tmpdir();
const sync = value => ({mode: 'sync', outcomes: [{kind: 'return', value, committed: true, ticks: 0}]});
const charge = {id: 'ch_1', status: 'succeeded'};
// Two concurrent calls: the first answers after three scheduler turns, the second after one, so the second completes first.
const concurrent = {mode: 'async', outcomes: [{kind: 'return', value: 'a', committed: false, ticks: 3}, {kind: 'return', value: 'b', committed: false, ticks: 1}]};

const CASES = {
  python: {entry: 'shop/orders.py', symbol: 'place_order', arguments: ['A-1', 2],
    cuts: {client: {controlId: 'db', operations: {insert: {mode: 'async', outcomes: [{kind: 'return', value: {id: 7, status: 'new'}, committed: true, ticks: 1}]}}}, send: {controlId: 'mail', operations: {$call: sync('queued')}}},
    expected: {id: 7, total: 10, mail: 'real-status'}},
  'python-fastapi': {entry: 'shop/api.py', symbol: 'create_order', arguments: ['A-1', 3],
    cuts: {gateway: {controlId: 'payments', operations: {charge: sync(charge)}}}, expected: {sku: 'A-1', charge: 'ch_1'}},
  ruby: {entry: 'app.rb', symbol: 'charge_order', arguments: [2],
    cuts: {'Payments::Gateway': {controlId: 'payments', operations: {charge: sync(charge)}}}, expected: {charge: 'ch_1', gateway: 'real-status'}},
  'ruby-sinatra': {entry: 'app.rb', symbol: 'charge_order', arguments: [2],
    cuts: {'Payments::Gateway': {controlId: 'payments', operations: {charge: sync(charge)}}}, expected: {charge: 'ch_1', app: 'Sinatra::Application'}},
  php: {entry: 'orders.php', symbol: 'place_order', arguments: ['A-1', 2],
    cuts: {Mailer: {controlId: 'mail', operations: {send: sync('queued')}}}, expected: {sku: 'A-1', total: 10, sent: 'queued', mail: 'real-status'}},
  'python-async': {entry: 'feed/service.py', symbol: 'gather', arguments: [[1, 2]], concurrent: true,
    cuts: {fetch: {controlId: 'feed', operations: {$call: concurrent}}}, expected: ['a', 'b']},
  'ruby-async': {entry: 'app.rb', symbol: 'gather', arguments: [[1, 2]], concurrent: true,
    cuts: {'Feed::Client': {controlId: 'feed', operations: {fetch: concurrent}}}, expected: ['a', 'b']},
  'php-amp': {entry: 'feed.php', symbol: 'gather', arguments: [[1, 2]], concurrent: true,
    cuts: {Client: {controlId: 'feed', operations: {fetch: concurrent}}}, expected: ['a', 'b']},
  'php-react': {entry: 'feed.php', symbol: 'gather', arguments: [[1, 2]], concurrent: true,
    cuts: {Client: {controlId: 'feed', operations: {fetch: concurrent}}}, expected: ['a', 'b']},
  'php-symfony': {entry: 'billing.php', symbol: 'charge_order', arguments: [3],
    cuts: {Gateway: {controlId: 'payments', operations: {charge: sync(charge)}}}, expected: {status: 201, body: {charge: 'ch_1'}}},
};

function repository(name) {
  const directory = fs.mkdtempSync(path.join(cache, `pw-module-${name}-`));
  fs.cpSync(path.join(fixtures, name), directory, {recursive: true});
  const git = (...args) => execFileSync('git', ['-C', directory, ...args], {encoding: 'utf8'});
  git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'fixture');
  return {repository: directory, revision: git('rev-parse', 'HEAD').trim(), repositoryId: `fixture-${name}`, cacheDirectory: fs.mkdtempSync(path.join(cache, 'pw-module-cache-'))};
}

function plan(inventory, item) {
  const cuts = Object.entries(item.cuts).map(([exportName, cut]) => {
    const candidate = inventory.candidates.find(entry => entry.coordinate.exportName === exportName);
    assert.ok(candidate, `discovery proves ${exportName}`);
    assert.equal(candidate.completeness, 'exact', `${exportName} is exact`);
    return {candidateId: candidate.id, operations: Object.keys(cut.operations).sort(), capabilities: ['respond'], controlId: cut.controlId};
  });
  return {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: {arguments: item.arguments, argv: [], env: {}, stdin: null, files: []}, cuts,
    controls: {schemaVersion: 1, ports: Object.values(item.cuts).map(cut => ({id: cut.controlId, kind: 'boundary', operations: cut.operations}))}, networkModels: [], clock: null, randomSeed: null};
}

for (const [name, item] of Object.entries(CASES)) {
  test(`a ${name} function runs in its module world and the receipt is re-verified from the guest report`, {skip: !enabled || !selected.has(name), timeout: 3_600_000}, async () => {
    const source = repository(name);
    const discovery = moduleWorldDiscovery(source, {entryPath: item.entry, symbol: item.symbol});
    const world = plan(discovery.inventory, item);
    const backend = new DockerBackend({timeoutMs: 1_800_000});
    const adapter = createModuleWorldAssuranceAdapter({backend, allowBuildNetwork: true, timeoutMs: 180_000, memoryMiB: 1024, cpus: 2});
    const result = await adapter.execute({source, node: {id: 'trigger', role: 'trigger', code: 'executed', fidelity: 'simulated'}, input: {entryPath: item.entry, symbol: item.symbol, world}, signal: AbortSignal.timeout(3_500_000)});
    assert.equal(result.status, 'passed');
    const verified = validateModuleWorldEvidence(result.evidence.moduleWorld, moduleAdapterRegistry());
    assert.deepEqual(verified.observation, {completed: true, value: item.expected, error: null}, JSON.stringify(verified.observation));
    assert.equal(verified.determinismRuns, 2);
    for (const cut of verified.receipt.cuts) {
      assert.deepEqual([cut.installed, cut.unused, cut.unexpected], [true, [], []], `cut ${cut.candidateId}`);
      assert.ok(cut.calls >= 1);
      assert.equal(cutFidelity(cut, Date.now()).label, 'simulated');
    }
    assert.deepEqual(verified.receipt.escapes, []);
    assert.deepEqual(verified.audit.unexpected, []);
    assert.deepEqual(verified.audit.pending, []);
    if (item.concurrent) {
      // The language's own scheduler interleaved the calls: the slower first call completed after the second.
      const [first, second] = [...verified.audit.events].sort((left, right) => left.callSequence - right.callSequence);
      assert.ok(second.callSequence < first.completionSequence, 'both calls started before either completed');
      assert.ok(second.completionSequence < first.completionSequence, 'the call with fewer ticks completed first');
    }
  });
}

test('a cut whose plan omits an operation the entry calls is not a clean receipt', {skip: !enabled || !selected.has('python'), timeout: 3_600_000}, async () => {
  const source = repository('python');
  const discovery = moduleWorldDiscovery(source, {entryPath: CASES.python.entry, symbol: CASES.python.symbol});
  const world = plan(discovery.inventory, {...CASES.python, cuts: {client: CASES.python.cuts.client}});
  const backend = new DockerBackend({timeoutMs: 1_800_000});
  const adapter = createModuleWorldAssuranceAdapter({backend, allowBuildNetwork: true, timeoutMs: 180_000, memoryMiB: 1024, cpus: 2});
  const result = await adapter.execute({source, node: {id: 'trigger', role: 'trigger', code: 'executed', fidelity: 'simulated'}, input: {entryPath: CASES.python.entry, symbol: CASES.python.symbol, world}, signal: AbortSignal.timeout(3_500_000)});
  const verified = validateModuleWorldEvidence(result.evidence.moduleWorld, moduleAdapterRegistry());
  // The mailer is not cut, so the real one runs and fails: the world observes the failure instead of passing.
  assert.equal(verified.observation.completed, false);
  assert.match(verified.observation.error, /the real mailer must not answer the importer/u);
});
