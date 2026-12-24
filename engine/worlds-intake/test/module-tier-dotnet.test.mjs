import test from 'node:test';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {validateBoundaryInventory} from '@thewrkr/worlds-contracts/boundary-inventory';
import {createModuleAdapterRegistry} from '@thewrkr/worlds-contracts/module-adapter';
import {admitModuleTierPlan, moduleTierPlanJsonSchema} from '@thewrkr/worlds-contracts/module-tier';
import {dotnetModuleAdapter} from '@thewrkr/worlds-worker/module-tier/dotnet';
import {discoverModuleTierBoundaries, moduleTierLanguages} from '../src/module/module-tier-discovery.mjs';
import {moduleAdapterRegistry} from '../src/module/module-world-discovery.mjs';
import {maskCSharp} from '../src/module-tier/dotnet.mjs';

const fixtures = new URL('./fixtures/module-world/dotnet/', import.meta.url);
const adapter = {id: 'dotnet-module', version: '1.0.0', implementationDigest: `sha256:${'1'.repeat(64)}`, conformanceDigest: `sha256:${'2'.repeat(64)}`};
const revision = 'a'.repeat(40);
const walk = (root, prefix = '') => fs.readdirSync(path.join(root, prefix), {withFileTypes: true}).flatMap(entry => entry.isDirectory() ? walk(root, path.posix.join(prefix, entry.name)) : [path.posix.join(prefix, entry.name)]);
const fromDisk = root => ({files: walk(root), read: file => fs.readFileSync(path.join(root, file))});
const fromFiles = files => ({files: Object.keys(files), read: file => Buffer.from(files[file])});
const registry = createModuleAdapterRegistry([{manifest: dotnetModuleAdapter.manifest, identity: adapter}]);
const discover = (entryPath, source) => discoverModuleTierBoundaries({repository: 'fixture', revision, entryPath, source, registry});
const summary = inventory => inventory.candidates.map(candidate => [candidate.completeness, candidate.coordinate.importer, candidate.coordinate.specifier, candidate.coordinate.exportName, candidate.operations.join(','),
  candidate.anchors.map(item => `${item.path}:${item.startLine}`).join(','), candidate.openFindings.map(item => item.code).join(',')].join(' ')).sort();

for (const fixture of ['cli', 'web']) {
  test(`the .NET ${fixture} fixture has its golden module inventory`, () => {
    const result = discover('Program.cs', fromDisk(fileURLToPath(new URL(`${fixture}/`, fixtures))));
    assert.deepEqual(validateBoundaryInventory(result.inventory), result.inventory);
    const golden = new URL(`${fixture}.inventory.json`, fixtures);
    if (process.env.WORLDS_UPDATE_GOLDEN === '1') fs.writeFileSync(golden, `${JSON.stringify(result.inventory, null, 2)}\n`);
    assert.deepEqual(result.inventory, JSON.parse(fs.readFileSync(golden, 'utf8')));
    assert.deepEqual(result.mechanisms, {module: 'startup-hook'});
    assert.equal(result.manifest.id, 'dotnet-module');
  });
}

test('the .NET cli inventory proves a container-replaced service, static and instance calls', () => {
  const {inventory} = discover('Program.cs', fromDisk(fileURLToPath(new URL('cli/', fixtures))));
  assert.deepEqual(summary(inventory), [
    'exact Checkout.cs Acme.Billing.AuditLog AuditLog Write Checkout.cs:11 ',
    // The registration line is anchored too: that is what makes the installer replace the registration.
    'exact Checkout.cs Acme.Billing.IPaymentGateway IPaymentGateway ChargeAsync Checkout.cs:10,Program.cs:6 ',
    'exact Program.cs Acme.Billing.Checkout Checkout PayAsync Program.cs:14 ',
    'exact Program.cs Acme.Billing.TaxTable TaxTable RateFor Program.cs:21 ',
  ]);
});

test('the ASP.NET Core fixture proves the injected endpoint service and a call inside the handler', () => {
  const {inventory} = discover('Program.cs', fromDisk(fileURLToPath(new URL('web/', fixtures))));
  assert.deepEqual(summary(inventory), [
    'exact Program.cs Storefront.Payments.Fees Fees For Program.cs:11 ',
    'exact Program.cs Storefront.Payments.IPaymentGateway IPaymentGateway ChargeAsync Program.cs:10,Program.cs:5 ',
  ]);
});

const limits = {
  'App.csproj': '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n',
  'Program.cs': [
    'using Acme.Tools;', 'using Newtonsoft.Json;', 'using static Acme.Tools.Clock;', '',
    'var calc = new Calculator();', 'calc.Add(1, 2);', 'Func<int, int, int> add = calc.Add;', 'var box = new Box<int>();', 'box.Put(1);', 'dynamic loose = calc;', 'loose.Add(1, 2);',
    'typeof(Store).GetMethod("Save");', 'var a = 1; var b = 2;', 'Store.Swap(ref a, ref b);', 'Console.WriteLine(Now());', 'Factory.Make().Add(3, 4);', 'Console.WriteLine(JsonConvert.SerializeObject(a));',
    'var name = nameof(Calculator.Add);', '"text".Shout();', '// calc.Add(9, 9) in a comment', 'var s = $"{calc.Add(5, 6)} and \\"Store.Save()\\"";', '',
  ].join('\n'),
  'Tools.cs': [
    'namespace Acme.Tools;', '', 'public sealed class Calculator { public int Add(int x, int y) => x + y; }', 'public sealed class Box<T> { public void Put(T value) { } }',
    'public static class Store', '{', '    public static void Save() { }', '    public static void Swap(ref int x, ref int y) { (x, y) = (y, x); }', '}',
    'public static class Clock { public static long Now() => 0; }', 'public static class Factory { public static Calculator Make() => new Calculator(); }',
    'public static class Text { public static string Shout(this string value) => value.ToUpperInvariant(); }', '',
  ].join('\n'),
};

test('.NET discovery names what it cannot prove: delegates, generics, by-ref, reflection, dynamic, unreadable receivers and package types', () => {
  const {inventory} = discover('Program.cs', fromFiles(limits));
  assert.deepEqual(summary(inventory), [
    'exact Program.cs Acme.Tools.Clock Clock Now Program.cs:15 ',
    'exact Program.cs Acme.Tools.Factory Factory Make Program.cs:16 ',
    'exact Program.cs Acme.Tools.Text Text Shout Program.cs:19 ',
    'open Program.cs Acme.Tools.Box Box Put Program.cs:9 dotnet-generic-type',
    // A call inside an interpolation hole is a call site; a comment and string text are not.
    'open Program.cs Acme.Tools.Calculator Calculator Add Program.cs:21,Program.cs:6,Program.cs:7 dotnet-delegate-value',
    'open Program.cs Acme.Tools.Store Store Save,Swap Program.cs:12,Program.cs:14 dotnet-byref-parameter,dotnet-reflection',
  ]);
  assert.deepEqual(inventory.gaps.map(gap => [gap.code, gap.anchors.map(item => item.startLine)]).sort(), [
    ['dotnet-dynamic', [11]], ['dotnet-package-types', [2]], ['dotnet-receiver-unresolved', [16]],
  ]);
  const offered = moduleTierPlanJsonSchema(inventory, registry).properties.cuts.items.anyOf.map(item => item.properties.candidateId.enum[0]);
  assert.equal(offered.length, 3, 'open candidates are never offered to the world author');
});

test('the C# mask keeps offsets and lines, blanks comments and strings, and keeps interpolation holes as code', () => {
  const text = 'var a = "x(y)"; // c.D()\nvar b = $"{c.E("q")} {{F()}}"; /* G() */ var r = @"H(""i"")";\nvar raw = """J()""";\n';
  const masked = maskCSharp(text);
  assert.equal(masked.length, text.length);
  assert.deepEqual(masked.split('\n').length, text.split('\n').length);
  assert.match(masked, /c\.E\(/u);
  for (const hidden of ['D()', 'F()', 'G()', 'H(', 'J()', 'x(y)', '"q"']) assert.ok(!masked.includes(hidden), hidden);
});

test('an unrelated edit keeps candidate ids and moving a call site changes them (rebind)', () => {
  const base = fromDisk(fileURLToPath(new URL('cli/', fixtures)));
  const ids = inventory => Object.fromEntries(inventory.candidates.map(candidate => [`${candidate.coordinate.importer}:${candidate.coordinate.exportName}`, candidate.id]));
  const before = ids(discover('Program.cs', base).inventory);
  const edit = (target, change) => ({files: base.files, read: file => file === target ? Buffer.from(change(base.read(file).toString('utf8'))) : base.read(file)});
  const unrelated = ids(discover('Program.cs', edit('TaxTable.cs', text => `${text}\n// An unrelated comment.\n`)).inventory);
  assert.deepEqual(unrelated, before, 'ids depend only on the importer, its call sites and their files');
  const moved = ids(discover('Program.cs', edit('Checkout.cs', text => text.replace('    public async Task<Receipt> PayAsync', '    // moved\n    public async Task<Receipt> PayAsync'))).inventory);
  assert.notEqual(moved['Checkout.cs:AuditLog'], before['Checkout.cs:AuditLog']);
  assert.notEqual(moved['Checkout.cs:IPaymentGateway'], before['Checkout.cs:IPaymentGateway']);
  assert.equal(moved['Program.cs:TaxTable'], before['Program.cs:TaxTable']);
});

test('a service with a second importer, or an uninjected receiver, is redirected at its call sites instead of replaced', () => {
  const base = fromDisk(fileURLToPath(new URL('cli/', fixtures)));
  const files = {...Object.fromEntries(base.files.map(file => [file, base.read(file).toString('utf8')])), 'Refunds.cs': 'namespace Acme.Billing;\n\npublic static class Refunds\n{\n    public static Task<Receipt> Retry(IPaymentGateway gateway) => gateway.ChargeAsync(new ChargeRequest("r", 1, "EUR"));\n}\n'};
  const {inventory} = discover('Program.cs', fromFiles(files));
  const gateway = inventory.candidates.filter(candidate => candidate.coordinate.specifier === 'Acme.Billing.IPaymentGateway').map(candidate => [candidate.coordinate.importer, candidate.anchors.map(item => `${item.path}:${item.startLine}`)]).sort();
  assert.deepEqual(gateway, [['Checkout.cs', ['Checkout.cs:10']], ['Refunds.cs', ['Refunds.cs:5']]]);
});

test('the .NET module adapter is registered in the one module adapter registry and admits plans for its inventory', () => {
  assert.ok(moduleTierLanguages().includes('dotnet'));
  const trusted = moduleAdapterRegistry().forLanguage('dotnet');
  assert.equal(moduleAdapterRegistry().trusted(trusted.identity), trusted);
  assert.equal(moduleAdapterRegistry().forPath('src/Program.cs'), trusted);
  const {inventory} = discoverModuleTierBoundaries({repository: 'fixture', revision, entryPath: 'Program.cs', source: fromDisk(fileURLToPath(new URL('cli/', fixtures)))});
  assert.deepEqual(inventory.adapter, trusted.identity);
  const gateway = inventory.candidates.find(candidate => candidate.coordinate.exportName === 'IPaymentGateway');
  const admission = admitModuleTierPlan({kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: {arguments: [], argv: [], env: {}, stdin: null, files: []},
    cuts: [{candidateId: gateway.id, operations: ['ChargeAsync'], capabilities: ['respond'], controlId: 'gateway'}],
    controls: {schemaVersion: 1, ports: [{id: 'gateway', kind: 'boundary', operations: {ChargeAsync: {mode: 'async', outcomes: [{kind: 'return', value: {id: 'ch_1', status: 'ok'}, committed: true, ticks: 0}]}}}]},
    networkModels: [], clock: null, randomSeed: null}, inventory, moduleAdapterRegistry());
  assert.equal(admission.mechanisms[gateway.id], 'startup-hook');
});
