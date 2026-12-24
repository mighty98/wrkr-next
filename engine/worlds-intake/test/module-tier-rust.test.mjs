import test from 'node:test';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {validateBoundaryInventory} from '@thewrkr/worlds-contracts/boundary-inventory';
import {createModuleAdapterRegistry} from '@thewrkr/worlds-contracts/module-adapter';
import {moduleTierPlanJsonSchema} from '@thewrkr/worlds-contracts/module-tier';
import {rustModuleAdapter} from '@thewrkr/worlds-worker/module-tier/rust';
import {discoverModuleTierBoundaries, moduleTierLanguages} from '../src/module/module-tier-discovery.mjs';
import {moduleAdapterRegistry} from '../src/module/module-world-discovery.mjs';

const fixtures = new URL('./fixtures/module-world/rust/', import.meta.url);
const adapter = {id: 'rust-module', version: '1.0.0', implementationDigest: `sha256:${'1'.repeat(64)}`, conformanceDigest: `sha256:${'2'.repeat(64)}`};
const revision = 'a'.repeat(40);
const walk = (root, prefix = '') => fs.readdirSync(path.join(root, prefix), {withFileTypes: true}).flatMap(entry => entry.isDirectory() ? (entry.name === 'target' ? [] : walk(root, path.posix.join(prefix, entry.name))) : [path.posix.join(prefix, entry.name)]);
const fromDisk = root => ({files: walk(root), read: file => fs.readFileSync(path.join(root, file))});
const fromFiles = files => ({files: Object.keys(files), read: file => Buffer.from(files[file])});
const registry = createModuleAdapterRegistry([{manifest: rustModuleAdapter.manifest, identity: adapter}]);
const discover = (entryPath, source) => discoverModuleTierBoundaries({repository: 'fixture', revision, entryPath, source, registry});
const summary = inventory => inventory.candidates.map(candidate => [candidate.completeness, candidate.coordinate.importer, candidate.coordinate.specifier, candidate.coordinate.exportName, candidate.operations.join(','), candidate.anchors.map(item => item.startLine === item.endLine ? item.startLine : `${item.startLine}-${item.endLine}`).join(','), candidate.openFindings.map(item => item.code).join(',')].join(' ')).sort();
const workspace = (members, extra = {}) => ({
  'Cargo.toml': `[workspace]\nmembers = [${members.map(name => `"${name}"`).join(', ')}]\n\n[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\n${members.map(name => `${name} = { path = "${name}" }`).join('\n')}\n${extra.dependencies ?? ''}`,
  ...Object.fromEntries(members.map(name => [`${name}/Cargo.toml`, `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\n${extra[name] ?? ''}`])),
});

for (const fixture of ['cli', 'axum']) {
  test(`the Rust ${fixture} fixture has its golden module inventory`, () => {
    const result = discover('src/main.rs', fromDisk(fileURLToPath(new URL(`${fixture}/`, fixtures))));
    assert.deepEqual(validateBoundaryInventory(result.inventory), result.inventory);
    const golden = new URL(`${fixture}.inventory.json`, fixtures);
    if (process.env.WORLDS_UPDATE_GOLDEN === '1') fs.writeFileSync(golden, `${JSON.stringify(result.inventory, null, 2)}\n`);
    assert.deepEqual(result.inventory, JSON.parse(fs.readFileSync(golden, 'utf8')));
    assert.deepEqual(result.mechanisms, {module: 'cargo-patch'});
    assert.equal(result.manifest.id, 'rust-module');
  });
}

test('the Rust cli inventory proves free functions, inherent methods and trait dispatch, and opens every limit it sees', () => {
  const {inventory} = discover('src/main.rs', fromDisk(fileURLToPath(new URL('cli/', fixtures))));
  assert.deepEqual(summary(inventory), [
    'exact src/main.rs billing charge charge 18 ',
    'exact src/main.rs billing refund refund 25 ',
    'exact src/main.rs billing::gateway Gateway authorize 8 ',
    'exact src/main.rs billing::gateway Stripe fee,new 17,23 ',
    'exact src/report.rs billing status status 6 ',
    'exact src/report.rs billing totals totals 7 ',
    'exact src/report.rs billing::gateway Gateway name 5 ',
    'open src/legacy.rs billing cents cents 13 rust-macro-call',
    'open src/legacy.rs billing ids ids 10 rust-impl-trait-return',
    'open src/legacy.rs billing largest largest 9 rust-generic-function',
    'open src/legacy.rs billing raw_cents raw_cents 11 rust-unsafe-extern',
    'open src/legacy.rs billing record record 8 rust-mutable-argument',
    'open src/legacy.rs billing started started 12 rust-type-unconvertible',
    'open src/legacy.rs billing status status 14 rust-function-pointer',
    'open src/legacy.rs billing::gateway Gateway authorize 16 rust-dyn-trait-dispatch-unproven',
  ]);
  assert.deepEqual(inventory.gaps, []);
  const offered = moduleTierPlanJsonSchema(inventory, registry).properties.cuts.items.anyOf.map(item => item.properties.candidateId.enum[0]);
  assert.equal(offered.length, 7, 'open candidates are never offered to the world author');
});

test('the Rust axum fixture proves a handler\'s calls through its state\'s trait object and an async function', () => {
  const {inventory} = discover('src/main.rs', fromDisk(fileURLToPath(new URL('axum/', fixtures))));
  assert.deepEqual(summary(inventory), [
    'exact src/main.rs payments PaymentGateway charge 35 ',
    'exact src/main.rs payments quote quote 31 ',
  ]);
  assert.deepEqual(inventory.gaps.map(gap => [gap.code, gap.detail.split(':')[0]]), [
    ['rust-external-crate', 'Calls into the crate axum are not module candidates'],
    ['rust-external-crate', 'Calls into the crate tokio are not module candidates'],
  ]);
});

test('Rust discovery names what it cannot prove', () => {
  const files = {
    ...workspace(['lib'], {dependencies: 'uuid = "1"\n', lib: 'serde = { version = "1", features = ["derive"] }\n'}),
    'src/main.rs': [
      'use lib::{Repo, Store, Tagged, Wire};',
      'macro_rules! twice { ($e:expr) => { $e; $e } }',
      'fn main() {',
      '    let repo: &dyn Repo<u8> = &lib::Memory;',
      '    repo.get(1);',
      '    lib::Store::new().put(5);',
      '    let wire = lib::wire();',
      '    wire.send(1);',
      '    lib::tagged(Tagged { name: String::new() });',
      '    twice!(lib::count(2));',
      '    let ids = uuid::Uuid::nil();',
      '    lib::fixed(1);',
      '    lib::split((1, 2));',
      '    lib::later(2);',
      '}',
    ].join('\n'),
    'lib/src/lib.rs': [
      'pub trait Repo<T> { fn get(&self, id: T) -> Option<T>; }',
      'pub struct Memory;',
      'impl Repo<u8> for Memory { fn get(&self, id: u8) -> Option<u8> { Some(id) } }',
      'pub struct Store;',
      'impl Store { pub fn new() -> Self { Store } pub fn put(&self, v: u64) -> u64 { v } }',
      'pub trait Wire { fn send(&self, v: u8) -> bool; }',
      'pub struct Line;',
      '#[derive(Wire)] pub struct Derived;',
      'impl Wire for Line { fn send(&self, v: u8) -> bool { v > 0 } }',
      'pub fn wire() -> Line { Line }',
      '#[derive(serde::Serialize)] pub struct Tagged { #[serde(rename = "n")] pub name: String }',
      'pub fn tagged(t: Tagged) -> u8 { t.name.len() as u8 }',
      'pub fn count(n: u8) -> u8 { n }',
      'pub const fn fixed(n: u8) -> u8 { n }',
      'pub fn split((a, b): (u8, u8)) -> u8 { a + b }',
      '#[tracing::instrument] pub fn later(n: u8) -> u8 { n }',
    ].join('\n'),
  };
  const {inventory} = discover('src/main.rs', fromFiles(files));
  assert.deepEqual(summary(inventory), [
    'exact src/main.rs lib Store new,put 6 ',
    'exact src/main.rs lib wire wire 7 ',
    'open src/main.rs lib Repo get 5 rust-generic-function',
    'open src/main.rs lib Wire send 8 rust-trait-impl-unproven',
    'open src/main.rs lib count count 10 rust-macro-call',
    'open src/main.rs lib fixed fixed 12 rust-const-function',
    'open src/main.rs lib later later 14 rust-macro-call',
    'open src/main.rs lib split split 13 rust-parameter-pattern',
    'open src/main.rs lib tagged tagged 9 rust-type-unconvertible',
  ]);
  assert.deepEqual(inventory.gaps.map(gap => [gap.code, gap.anchors.map(anchor => anchor.startLine)]), [['rust-external-crate', [11]]]);
});

test('Rust discovery reads async functions, Result aliases, user error types and serde types', () => {
  const files = {
    ...workspace(['core', 'api'], {api: 'core = { path = "../core" }\nserde = "1"\nserde_json = "1"\nanyhow = "1"\n'}),
    'src/main.rs': [
      'use api::Client;',
      'async fn run(client: &Client) {',
      '    let _ = client.fetch("a").await;',
      '    let _ = api::parse("x");',
      '    let _ = api::load(1);',
      '    let _ = api::Client::connect("db");',
      '    let _ = api::payload(api::Payload::default());',
      '}',
      'fn main() {}',
    ].join('\n'),
    'api/src/lib.rs': [
      'pub type Result<T> = std::result::Result<T, Error>;',
      '#[derive(Debug)] pub struct Error(String);',
      'impl From<&str> for Error { fn from(m: &str) -> Self { Error(m.to_string()) } }',
      'pub struct Client { pub url: String }',
      'impl Client {',
      '    pub async fn fetch(&self, key: &str) -> Result<Vec<u8>> { Ok(key.as_bytes().to_vec()) }',
      '    pub fn connect(url: &str) -> anyhow::Result<Client> { Ok(Client { url: url.into() }) }',
      '}',
      'pub fn parse(text: &str) -> Result<std::collections::BTreeMap<String, Option<f64>>> { Ok(Default::default()) }',
      'pub fn load(id: u32) -> Box<dyn std::future::Future<Output = u8>> { Box::new(async move { id as u8 }) }',
      '#[derive(Default, serde::Serialize, serde::Deserialize)] #[serde(rename_all = "camelCase")] pub struct Payload { pub item_id: u8 }',
      'pub fn payload(p: Payload) -> Payload { p }',
    ].join('\n'),
    'core/src/lib.rs': 'pub fn base() {}\n',
  };
  const {inventory} = discover('src/main.rs', fromFiles(files));
  assert.deepEqual(summary(inventory), [
    'exact src/main.rs api Client connect,fetch 3,6 ',
    'exact src/main.rs api parse parse 4 ',
    'exact src/main.rs api payload payload 7 ',
    'open src/main.rs api load load 5 rust-async-runtime-unknown',
  ]);
  assert.deepEqual(inventory.gaps.map(gap => gap.code), ['rust-library-calls-unscanned']);
});

test('an unrelated edit keeps candidate ids and moving a call site changes them (rebind)', () => {
  const root = fileURLToPath(new URL('cli/', fixtures));
  const base = fromDisk(root);
  const before = discover('src/main.rs', base).inventory;
  const ids = inventory => Object.fromEntries(inventory.candidates.map(candidate => [`${candidate.coordinate.importer} ${candidate.coordinate.exportName} ${candidate.completeness}`, candidate.id]));
  const edit = (file, change) => ({files: base.files, read: name => name === file ? Buffer.from(change(base.read(name).toString('utf8'))) : base.read(name)});
  // An edit outside every importer (the library's body) keeps every id.
  const library = discover('src/main.rs', edit('billing/src/lib.rs', text => text.replace('format!("real-{card}")', 'format!("live-{card}")'))).inventory;
  assert.deepEqual(ids(library), ids(before));
  // An edit of one importer changes only the ids anchored in it.
  const report = discover('src/main.rs', edit('src/report.rs', text => text.replace('/// Prints', '/// Writes'))).inventory;
  for (const [key, id] of Object.entries(ids(before))) {
    if (key.startsWith('src/report.rs')) assert.notEqual(ids(report)[key], id, key);
    else assert.equal(ids(report)[key], id, key);
  }
  // Moving the call site changes its candidate's id and anchors.
  const moved = discover('src/main.rs', edit('src/main.rs', text => text.replace('fn main() {', '\nfn main() {'))).inventory;
  const charge = inventory => inventory.candidates.find(candidate => candidate.coordinate.exportName === 'charge' && candidate.coordinate.importer === 'src/main.rs');
  assert.notEqual(charge(moved).id, charge(before).id);
  assert.deepEqual(charge(moved).anchors.map(item => item.startLine), [19]);
});

test('the Rust adapter is registered in the one module adapter registry', () => {
  assert.ok(moduleTierLanguages().includes('rust'));
  const trusted = moduleAdapterRegistry().forLanguage('rust');
  assert.equal(trusted.manifest.mechanism, 'cargo-patch');
  assert.deepEqual(trusted.manifest.operationModes, ['async', 'sync']);
  assert.equal(moduleAdapterRegistry().trusted(trusted.identity), trusted);
  assert.equal(moduleAdapterRegistry().forPath('src/main.rs'), trusted);
});
