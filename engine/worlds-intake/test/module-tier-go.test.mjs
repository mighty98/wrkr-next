import test from 'node:test';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {validateBoundaryInventory} from '@thewrkr/worlds-contracts/boundary-inventory';
import {createModuleAdapterRegistry} from '@thewrkr/worlds-contracts/module-adapter';
import {admitModuleTierPlan, moduleTierPlanJsonSchema} from '@thewrkr/worlds-contracts/module-tier';
import {goModuleAdapter} from '@thewrkr/worlds-worker/module-tier/go';
import {discoverModuleTierBoundaries, moduleTierLanguages} from '../src/module/module-tier-discovery.mjs';
import {moduleAdapterRegistry} from '../src/module/module-world-discovery.mjs';

const fixtures = new URL('./fixtures/module-world/go/', import.meta.url);
const adapter = {id: 'go-module', version: '1.0.0', implementationDigest: `sha256:${'1'.repeat(64)}`, conformanceDigest: `sha256:${'2'.repeat(64)}`};
const revision = 'a'.repeat(40);
const walk = (root, prefix = '') => fs.readdirSync(path.join(root, prefix), {withFileTypes: true}).flatMap(entry => entry.isDirectory() ? walk(root, path.posix.join(prefix, entry.name)) : [path.posix.join(prefix, entry.name)]);
const fromDisk = root => ({files: walk(root), read: file => fs.readFileSync(path.join(root, file))});
const fromFiles = files => ({files: Object.keys(files), read: file => Buffer.from(files[file])});
const registry = createModuleAdapterRegistry([{manifest: goModuleAdapter.manifest, identity: adapter}]);
const discover = (entryPath, source) => discoverModuleTierBoundaries({repository: 'fixture', revision, entryPath, source, registry});
const summary = inventory => inventory.candidates.map(candidate => [candidate.completeness, candidate.coordinate.importer, candidate.coordinate.specifier, candidate.coordinate.exportName, candidate.operations.join(','), candidate.anchors.map(item => item.startLine).join(','), candidate.openFindings.map(item => item.code).join(',')].join(' ')).sort();

for (const fixture of ['cli', 'gin']) {
  test(`the Go ${fixture} fixture has its golden module inventory`, () => {
    const result = discover('main.go', fromDisk(fileURLToPath(new URL(`${fixture}/`, fixtures))));
    assert.deepEqual(validateBoundaryInventory(result.inventory), result.inventory);
    const golden = new URL(`${fixture}.inventory.json`, fixtures);
    if (process.env.WORLDS_UPDATE_GOLDEN === '1') fs.writeFileSync(golden, `${JSON.stringify(result.inventory, null, 2)}\n`);
    assert.deepEqual(result.inventory, JSON.parse(fs.readFileSync(golden, 'utf8')));
    assert.deepEqual(result.mechanisms, {module: 'build-overlay'});
    assert.equal(result.manifest.id, 'go-module');
    assert.ok(result.inventory.gaps.some(gap => gap.code === 'go-unseen-call-sites'));
  });
}

test('the Go cli inventory proves function and typed-receiver calls and opens a function used as a value', () => {
  const {inventory} = discover('main.go', fromDisk(fileURLToPath(new URL('cli/', fixtures))));
  assert.deepEqual(summary(inventory), [
    'exact main.go example.com/shop/pay Charge Charge 16 ',
    'exact main.go example.com/shop/pay Gateway Refund 23 ',
    'exact main.go example.com/shop/pay NewGateway NewGateway 34 ',
    'open audit.go example.com/shop/pay Lookup Lookup 6,9 go-function-value',
  ]);
  const schema = moduleTierPlanJsonSchema(inventory, registry);
  const offered = schema.properties.cuts.items.anyOf.map(item => item.properties.candidateId.enum[0]);
  assert.equal(offered.length, 3, 'the open candidate is never offered to the world author');
});

test('the Go gin fixture proves calls into a repository package and the framework', () => {
  const {inventory} = discover('main.go', fromDisk(fileURLToPath(new URL('gin/', fixtures))));
  assert.deepEqual(summary(inventory), [
    'exact main.go example.com/storefront/billing Price Price 18 ',
    'exact main.go example.com/storefront/billing Processor Charge 23 ',
    'exact main.go github.com/gin-gonic/gin Context DefaultQuery,JSON,Param 17,18,20,25,28 ',
    'exact main.go github.com/gin-gonic/gin New New 33 ',
    'exact main.go github.com/gin-gonic/gin SetMode SetMode 32 ',
  ]);
});

test('Go discovery names what it cannot prove: method values, generics, ambiguous receivers, dot imports and the standard library', () => {
  const files = {
    'go.mod': 'module example.com/app\n\ngo 1.22\n',
    'main.go': [
      'package main', '', 'import (', '\t"fmt"', '\t. "example.com/app/dot"', '\t"example.com/app/store"', '\tstr "example.com/app/store/v2"', ')', '',
      'var s store.Client', '', 'func main() {', '\tfmt.Println("x")', '\tget := s.Get', '\t_ = get', '\ts.Get("k")', '\tstore.Map[int](nil)', '\tstr.Open() // a call through an alias', '\t// store.Gone()', '\tvalue := "store.Ignored()"', '\t_ = value', '\tHelper()', '}', '',
      'func other(s store.Other) { s.Put() }', '',
    ].join('\n'),
    'dot/dot.go': 'package dot\n\nfunc Helper() {}\n',
    'store/store.go': 'package store\n\ntype Client struct{}\n\nfunc (Client) Get(k string) string { return k }\n\nfunc Map[T any](v []T) []T { return v }\n\ntype Other struct{}\n\nfunc (Other) Put() {}\n',
    'store/v2/store.go': 'package store\n\nfunc Open() {}\n',
  };
  const {inventory} = discover('main.go', fromFiles(files));
  assert.deepEqual(summary(inventory), [
    'exact main.go example.com/app/store/v2 Open Open 18 ',
    'open main.go example.com/app/store Map Map 17 go-generic-instantiation',
  ]);
  assert.deepEqual(inventory.gaps.filter(gap => gap.anchors.length).map(gap => [gap.code, gap.anchors.map(item => item.startLine)]).sort(), [
    ['go-dot-import', [5]], ['go-receiver-type-ambiguous', [16]], ['go-receiver-type-ambiguous', [25]],
  ]);
});

test('an unrelated edit keeps candidate ids and moving a call site changes them (rebind)', () => {
  const root = fileURLToPath(new URL('cli/', fixtures));
  const base = fromDisk(root);
  const before = discover('main.go', base).inventory;
  const edited = {files: base.files, read: file => file === 'pay/pay.go' ? Buffer.concat([base.read(file), Buffer.from('\n// An unrelated comment.\n')]) : base.read(file)};
  const unrelated = discover('main.go', edited).inventory;
  const ids = inventory => Object.fromEntries(inventory.candidates.map(candidate => [`${candidate.coordinate.importer}:${candidate.coordinate.exportName}`, candidate.id]));
  const moved = {files: base.files, read: file => file === 'main.go' ? Buffer.from(base.read(file).toString('utf8').replace('func (c checkout) run', '// moved\nfunc (c checkout) run')) : base.read(file)};
  const after = discover('main.go', moved).inventory;
  assert.deepEqual(ids(unrelated), ids(before), 'ids depend only on the importer and its call sites');
  assert.notEqual(ids(after)['main.go:Charge'], ids(before)['main.go:Charge']);
  assert.equal(ids(after)['audit.go:Lookup'], ids(before)['audit.go:Lookup']);
});

test('the Go module adapter is registered in the one module adapter registry and admits plans for its inventory', () => {
  assert.ok(moduleTierLanguages().includes('go'));
  const trusted = moduleAdapterRegistry().forLanguage('go');
  assert.equal(moduleAdapterRegistry().trusted(trusted.identity), trusted);
  assert.equal(moduleAdapterRegistry().trusted({...trusted.identity, implementationDigest: `sha256:${'9'.repeat(64)}`}), null);
  const {inventory, mechanisms} = discoverModuleTierBoundaries({repository: 'fixture', revision, entryPath: 'main.go', source: fromDisk(fileURLToPath(new URL('cli/', fixtures)))});
  assert.deepEqual(inventory.adapter, trusted.identity);
  assert.deepEqual(mechanisms, {module: 'build-overlay'});
  const charge = inventory.candidates.find(candidate => candidate.coordinate.exportName === 'Charge');
  const admission = admitModuleTierPlan({kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: {arguments: [], argv: [], env: {}, stdin: null, files: []},
    cuts: [{candidateId: charge.id, operations: ['Charge'], capabilities: ['respond'], controlId: 'payments'}],
    controls: {schemaVersion: 1, ports: [{id: 'payments', kind: 'boundary', operations: {Charge: {mode: 'sync', outcomes: [{kind: 'return', value: {id: 'ch_1', amount: 50}, committed: true, ticks: 0}]}}}]},
    networkModels: [], clock: null, randomSeed: null}, inventory, moduleAdapterRegistry());
  assert.equal(admission.mechanisms[charge.id], 'build-overlay');
});
