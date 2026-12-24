import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {admitModuleWorldPlan} from '@thewrkr/worlds-contracts/module-adapter';
import {discoverModuleBoundaries, moduleAdapterRegistry} from '@thewrkr/worlds-intake/module/module-world-discovery';
import {moduleWorldConfiguration, observeModuleWorld} from '@thewrkr/worlds-worker/module/module-world-runtime';

/** The Ruby installer, guest and observer on the local interpreter (Ruby 2.6 or later), without a container. */
const guest = fileURLToPath(new URL('../src/module-guests/ruby/', import.meta.url));
const ruby = spawnSync('ruby', ['--version']).status === 0;
const files = {
  'lib/payments.rb': 'module Payments\n  class Gateway\n    def self.charge(amount)\n      raise "the real gateway must not answer the importer"\n    end\n\n    def self.status\n      "real-status"\n    end\n  end\nend\n',
  'lib/other.rb': 'require_relative "payments"\n\ndef other_charge\n  Payments::Gateway.charge(1)\nrescue RuntimeError\n  "real-from-other"\nend\n',
  'app.rb': [
    'require_relative "lib/payments"',
    'require_relative "lib/other"',
    '',
    'module Shop',
    '  class Checkout',
    '    def self.total(amount)',
    '      Payments::Gateway.charge(amount)',
    '    end',
    '  end',
    'end',
    '',
    'def charge(amount)',
    '  receipt = Shop::Checkout.total(amount)',
    '  session = Payments::Gateway.new("key")',
    '  { "receipt" => receipt, "other" => other_charge, "session" => session.status }',
    'end',
    '',
  ].join('\n'),
};
function repository() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-module-ruby-'));
  for (const [file, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, file)), {recursive: true}); fs.writeFileSync(path.join(root, file), text); }
  return {root, source: {files: Object.keys(files).sort(), read: file => fs.readFileSync(path.join(root, file))}};
}
const sync = value => ({mode: 'sync', outcomes: [{kind: 'return', value, committed: true, ticks: 0}]});

test('the ruby guest answers a cut constant only for calls from the importer, through its proven nesting', {skip: !ruby && 'ruby is not installed'}, () => {
  const {root, source} = repository();
  const discovered = discoverModuleBoundaries({repository: 'fixture', revision: 'a'.repeat(40), entryPath: 'app.rb', symbol: 'charge', source});
  const gateway = discovered.inventory.candidates.find(candidate => candidate.coordinate.exportName === 'Payments::Gateway');
  assert.equal(gateway.completeness, 'open', 'one constant used from two lexical nestings is open');
  assert.deepEqual(gateway.openFindings.map(finding => finding.code), ['ambiguous-constant-lookup']);
  // The same file with the nested use made absolute is exact.
  const absolute = {...source, read: file => file === 'app.rb' ? Buffer.from(files[file].replace('      Payments::Gateway.charge', '      ::Payments::Gateway.charge').replace('  session = Payments::Gateway.new', '  session = ::Payments::Gateway.new')) : source.read(file)};
  fs.writeFileSync(path.join(root, 'app.rb'), absolute.read('app.rb'));
  const exact = discoverModuleBoundaries({repository: 'fixture', revision: 'a'.repeat(40), entryPath: 'app.rb', symbol: 'charge', source: absolute});
  const cut = exact.inventory.candidates.find(candidate => candidate.coordinate.exportName === 'Payments::Gateway');
  assert.equal(cut.completeness, 'exact');
  assert.equal(cut.coordinate.specifier, 'lib/payments.rb');
  assert.deepEqual(cut.operations, ['$new', 'charge']);
  const admission = admitModuleWorldPlan({kind: 'WorldsWorldPlan', version: 1, inventoryDigest: exact.inventory.digest, inputs: {arguments: [5], argv: [], env: {}, stdin: null, files: []},
    cuts: [{candidateId: cut.id, operations: ['$new', 'charge'], capabilities: ['respond'], controlId: 'pay'}],
    controls: {schemaVersion: 1, ports: [{id: 'pay', kind: 'boundary', operations: {charge: sync('ok-5'), $new: sync({$control: 'session'})}}, {id: 'session', kind: 'boundary', operations: {status: sync('open')}}]},
    networkModels: [], clock: null, randomSeed: null}, exact.inventory, moduleAdapterRegistry());
  assert.ok(admitModuleWorldPlan({...admission.plan, controls: {schemaVersion: 1, ports: [{id: 'pay', kind: 'boundary', operations: {charge: {...sync('x'), mode: 'async'}, $new: sync({$control: 'session'})}}, {id: 'session', kind: 'boundary', operations: {status: sync('open')}}]}}, exact.inventory, moduleAdapterRegistry()), 'the Ruby adapter answers async operations');
  const world = path.join(root, '.world');
  fs.mkdirSync(world);
  const configuration = moduleWorldConfiguration({admission, inventory: exact.inventory, bindings: exact.bindings, workdir: root});
  configuration.auditPath = path.join(world, 'audit.json');
  fs.writeFileSync(path.join(world, 'world.json'), JSON.stringify(configuration));
  const result = spawnSync('ruby', [path.join(guest, 'worlds_module_runner.rb'), root, 'app.rb', 'charge'], {cwd: root, encoding: 'utf8', env: {...process.env, RUBYOPT: `-r${path.join(guest, 'worlds_module_guest.rb')}`, WORLDS_MODULE_WORLD: path.join(world, 'world.json')}});
  assert.equal(result.status, 0, result.stderr);
  const observed = observeModuleWorld({admission, inventory: exact.inventory, report: fs.readFileSync(configuration.auditPath)});
  assert.deepEqual(observed.observation, {completed: true, value: {receipt: 'ok-5', other: 'real-from-other', session: 'open'}, error: null});
  assert.deepEqual(observed.receipt.cuts.map(item => [item.installed, item.calls, item.unused, item.unexpected]), [[true, 3, [], []]]);
  assert.deepEqual(observed.audit.events.map(event => `${event.controlId}.${event.operation}`), ['pay.charge', 'pay.$new', 'session.status']);
  assert.deepEqual(observed.receipt.escapes, []);
});

test('a keyword call reaches a Ruby cut as one trailing $keywords object on Ruby 2 and Ruby 3', {skip: !ruby && 'ruby is not installed'}, () => {
  const script = [
    `require ${JSON.stringify(path.join(guest, 'worlds_controls.rb'))}`,
    'C = Worlds::Controls',
    'answer = { "mode" => "sync", "outcomes" => [{ "kind" => "return", "value" => 1, "committed" => false, "ticks" => 0 }, { "kind" => "return", "value" => 2, "committed" => false, "ticks" => 0 }] }',
    'c = C.create({ "ports" => [{ "id" => "m", "kind" => "boundary", "operations" => { "deliver" => answer } }] })',
    'r = c.hydrate({ "$control" => "m" })',
    'r.deliver("ops", to: "x")',
    'r.deliver({ "to" => "y" })',
    'puts C.js_json(c.audit["events"].map { |e| e["argumentShape"] })',
  ].join('\n');
  const result = spawnSync('ruby', ['-e', script], {encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr);
  const [keywords, positional] = JSON.parse(result.stdout);
  assert.deepEqual(keywords.items.map(item => item.type), ['string', 'object']);
  assert.deepEqual(keywords.items[1].fields.map(field => field.name), ['$keywords'], 'keywords are one trailing object');
  assert.deepEqual(positional.items[0].fields.map(field => field.name), ['to'], 'a String-keyed hash stays a positional argument');
});

test('an async operation in Ruby product code is awaited by yielding the fiber once per tick', {skip: !ruby && 'ruby is not installed'}, () => {
  const script = [
    `require ${JSON.stringify(path.join(guest, 'worlds_controls.rb'))}`,
    'C = Worlds::Controls',
    'slow = { "mode" => "async", "outcomes" => [{ "kind" => "return", "value" => "slow", "committed" => false, "ticks" => 3 }] }',
    'fail = { "mode" => "async", "outcomes" => [{ "kind" => "throw", "error" => "declined", "ambiguity" => "clear-failure", "ticks" => 1 }] }',
    'c = C.create({ "ports" => [{ "id" => "m", "kind" => "boundary", "operations" => { "slow" => slow, "fail" => fail } }] }, product: true)',
    'r = c.hydrate({ "$control" => "m" })',
    'value = r.slow',
    'error = begin; r.fail; rescue => e; e.message; end',
    'puts C.js_json([value, error, c.audit["pending"].length])',
  ].join('\n');
  const result = spawnSync('ruby', ['-e', script], {encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ['slow', 'declined', 0], 'the value, not a pending handle, and nothing left pending');
});
