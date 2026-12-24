import {fileURLToPath} from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync, spawnSync} from 'node:child_process';
import {admitModuleTierPlan, moduleGuestPlan, sealModuleTierReceipt, validateModuleGuestAudit} from '@thewrkr/worlds-contracts/module-tier';
import {discoverModuleTierBoundaries} from '@thewrkr/worlds-intake/module/module-tier-discovery';
import {moduleAdapterRegistry} from '@thewrkr/worlds-intake/module/module-world-discovery';
import {installRustCuts} from '../src/module-tier/rust-install.mjs';
import {RUST_MODULE_GUEST_DIRECTORY} from '../src/module-tier/rust.mjs';

/**
 * The Rust installer on a real toolchain: it patches a build copy of the
 * repository so the anchored calls are answered from their control ports
 * (a free function, an inherent method and a trait method through `dyn`),
 * keeps every line where it was, builds `--locked`, counts a call of a cut
 * function from an unanchored line of its importer as an escape, and refuses
 * a cut whose anchors moved. Runs when a local `cargo` exists.
 */
const cargo = spawnSync('cargo', ['--version']).status === 0;
const fixture = fileURLToPath(new URL('../../worlds-intake/test/fixtures/module-world/rust/cli/', import.meta.url));
const walk = (root, prefix = '') => fs.readdirSync(path.join(root, prefix), {withFileTypes: true}).flatMap(entry => entry.isDirectory() ? (entry.name === 'target' ? [] : walk(root, path.posix.join(prefix, entry.name))) : [path.posix.join(prefix, entry.name)]);
const sync = value => ({kind: 'return', value, committed: true, ticks: 0});

function world(root, cuts) {
  const {inventory} = discoverModuleTierBoundaries({repository: 'fixture', revision: 'a'.repeat(40), entryPath: 'src/main.rs', source: {files: walk(root), read: file => fs.readFileSync(path.join(root, file))}});
  const id = (importer, name) => inventory.candidates.find(candidate => candidate.coordinate.importer === importer && candidate.coordinate.exportName === name).id;
  const plan = {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: {arguments: [], argv: [], env: {}, stdin: null, files: []},
    cuts: cuts.map(cut => ({candidateId: id(cut.importer ?? 'src/main.rs', cut.name), operations: Object.keys(cut.operations), capabilities: ['respond'], controlId: cut.port})),
    controls: {schemaVersion: 1, ports: cuts.map(cut => ({id: cut.port, kind: 'boundary', operations: cut.operations}))}, networkModels: [], clock: null, randomSeed: null};
  const admission = admitModuleTierPlan(plan, inventory, moduleAdapterRegistry());
  return {inventory, admission, guestPlan: moduleGuestPlan(admission, inventory)};
}
function build(root, guestPlan) {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-rust-cuts-'));
  const copy = path.join(stage, 'src');
  fs.cpSync(root, copy, {recursive: true});
  const install = installRustCuts({root: copy, entryPath: 'src/main.rs', cuts: guestPlan.cuts, guestSource: RUST_MODULE_GUEST_DIRECTORY, guestDirectory: path.join(stage, 'guest')});
  for (const file of walk(root).filter(name => name.endsWith('.rs'))) assert.equal(fs.readFileSync(path.join(copy, file), 'utf8').split('\n').length, fs.readFileSync(path.join(root, file), 'utf8').split('\n').length, `${file} keeps its lines`);
  execFileSync('cargo', ['build', '--locked', '--offline', '--quiet'], {cwd: copy, stdio: ['ignore', 'pipe', 'pipe'], env: {...process.env, CARGO_TARGET_DIR: path.join(stage, 'target')}});
  return {stage, install, app: path.join(stage, 'target', 'debug', 'shop')};
}
function run({stage, app}, guestPlan, args = []) {
  fs.writeFileSync(path.join(stage, 'module-plan.json'), JSON.stringify(guestPlan));
  const result = spawnSync(app, args, {env: {PATH: process.env.PATH, WORLDS_MODULE_PLAN: path.join(stage, 'module-plan.json'), WORLDS_MODULE_AUDIT: path.join(stage, 'module-audit.json')}, encoding: 'utf8'});
  return {status: result.status, stdout: result.stdout, stderr: result.stderr, audit: validateModuleGuestAudit(JSON.parse(fs.readFileSync(path.join(stage, 'module-audit.json'), 'utf8')))};
}

test('the Rust installer answers the anchored calls from their ports and builds locked', {skip: !cargo, timeout: 600_000}, () => {
  const {inventory, admission, guestPlan} = world(fixture, [
    {name: 'charge', port: 'payments', operations: {charge: {mode: 'sync', outcomes: [sync({id: 'ch_1', cents: 500, card: null})]}}},
    {name: 'Gateway', port: 'gateway', operations: {authorize: {mode: 'sync', outcomes: [{kind: 'throw', error: 'gateway timeout', ambiguity: 'clear-failure', ticks: 0}]}}},
    {name: 'Stripe', port: 'stripe', operations: {new: {mode: 'sync', outcomes: [sync({key: 'sk_world'})]}, fee: {mode: 'sync', outcomes: [sync(42)]}}},
    {name: 'refund', port: 'refunds', operations: {refund: {mode: 'sync', outcomes: [{kind: 'throw', error: 'refund window closed', ambiguity: 'clear-failure', ticks: 0}]}}},
  ]);
  const built = build(fixture, guestPlan);
  assert.deepEqual(built.install.refused, []);
  const {status, stdout, audit} = run(built, guestPlan);
  assert.equal(status, 0);
  assert.deepEqual(stdout.split('\n').slice(0, 4), ['charged ch_1 500 None', 'authorize failed: gateway timeout', 'fee 42', 'refund failed: billing error: refund window closed']);
  assert.deepEqual(audit.installed.map(item => [item.sites, item.method]).sort(), [[1, 'cargo-patch-function'], [1, 'cargo-patch-function'], [1, 'cargo-patch-trait-impl'], [2, 'cargo-patch-method']].sort());
  const receipt = sealModuleTierReceipt({admission, inventory, guestAudit: audit});
  assert.deepEqual(receipt.cuts.map(cut => [cut.mechanism, cut.installed, cut.calls, cut.unused.length, cut.unexpected.length]), receipt.cuts.map(cut => ['cargo-patch', true, cut.calls, 0, 0]));
  assert.equal(receipt.cuts.reduce((total, cut) => total + cut.calls, 0), 5);
  assert.deepEqual(receipt.escapes, []);
  // Without the world's environment the same binary runs the real code.
  const plain = spawnSync(built.app, [], {env: {PATH: process.env.PATH}, encoding: 'utf8'});
  assert.match(plain.stdout, /^charged real-tok_visa 500 Some\("tok_visa"\)\nauthorize approved\nfee 15\nrefunded 500\n/u);
});

test('a call of a cut function from an unanchored line is an escape, and moved anchors refuse the cut', {skip: !cargo, timeout: 600_000}, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-rust-fixture-'));
  fs.cpSync(fixture, root, {recursive: true});
  const cut = {name: 'charge', port: 'payments', operations: {charge: {mode: 'sync', outcomes: [sync({id: 'ch_1', cents: 1, card: null})]}}};
  const {inventory, admission, guestPlan} = world(root, [cut]);
  // A call discovery cannot see (it comes from a macro of the importer): it runs the real function and is counted.
  fs.writeFileSync(path.join(root, 'src/main.rs'), fs.readFileSync(path.join(root, 'src/main.rs'), 'utf8')
    .replace('mod report;', 'mod report; macro_rules! again { () => { charge(1, "tok_again") }; }').replace('    legacy::run(&receipt);', '    legacy::run(&receipt); let _ = again!();'));
  const {audit} = run(build(root, guestPlan), guestPlan);
  const receipt = sealModuleTierReceipt({admission, inventory, guestAudit: audit});
  assert.deepEqual(receipt.cuts.map(item => [item.installed, item.calls]), [[true, 1]]);
  assert.deepEqual(receipt.escapes.map(item => [item.coordinate.exportName, item.disposition, item.attempts]), [['charge', 'uncontrolled', 1]]);

  const moved = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-rust-fixture-'));
  fs.cpSync(fixture, moved, {recursive: true});
  const shifted = world(moved, [cut]);
  fs.writeFileSync(path.join(moved, 'src/main.rs'), fs.readFileSync(path.join(moved, 'src/main.rs'), 'utf8').replace('fn main() {', '// moved\nfn main() {'));
  const refusedBuild = build(moved, shifted.guestPlan);
  const refused = run(refusedBuild, shifted.guestPlan);
  assert.match(refused.audit.refused[0].reason, /call sites in the build source differ/u);
  assert.match(refused.stdout, /^charged real-tok_visa/u, 'a refused cut leaves the real function in place');
  assert.deepEqual(sealModuleTierReceipt({admission: shifted.admission, inventory: shifted.inventory, guestAudit: refused.audit}).cuts.map(item => item.installed), [false]);
});
