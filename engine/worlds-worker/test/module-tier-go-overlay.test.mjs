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

/**
 * The Go installer on a real toolchain: it type-checks the anchored calls,
 * rewrites them through `go build -overlay` to wrappers that answer from the
 * control port, counts other calls of a cut symbol as escapes, refuses a cut
 * whose anchored line holds no confirmed call, and leaves the repository's
 * files untouched. Runs when a local `go` toolchain exists.
 */
const go = spawnSync('go', ['version']).status === 0;
const fixture = fileURLToPath(new URL('../../worlds-intake/test/fixtures/module-world/go/cli/', import.meta.url));
const generator = fileURLToPath(new URL('../src/instrumentation/go-module-cut-overlay.go', import.meta.url));
const controls = fileURLToPath(new URL('../src/instrumentation/go-module-controls/controls.go', import.meta.url));
const walk = (root, prefix = '') => fs.readdirSync(path.join(root, prefix), {withFileTypes: true}).flatMap(entry => entry.isDirectory() ? walk(root, path.posix.join(prefix, entry.name)) : [path.posix.join(prefix, entry.name)]);

function world(root, cuts) {
  const {inventory} = discoverModuleTierBoundaries({repository: 'fixture', revision: 'a'.repeat(40), entryPath: 'main.go', source: {files: walk(root), read: file => fs.readFileSync(path.join(root, file))}});
  const id = name => inventory.candidates.find(candidate => candidate.coordinate.exportName === name).id;
  const plan = {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: {arguments: [], argv: [], env: {}, stdin: null, files: []},
    cuts: cuts.map(cut => ({candidateId: id(cut.name), operations: [cut.operation], capabilities: ['respond'], controlId: cut.port})),
    controls: {schemaVersion: 1, ports: cuts.map(cut => ({id: cut.port, kind: 'boundary', operations: {[cut.operation]: {mode: 'sync', outcomes: cut.outcomes}}}))}, networkModels: [], clock: null, randomSeed: null};
  const admission = admitModuleTierPlan(plan, inventory, moduleAdapterRegistry());
  return {inventory, admission, guestPlan: moduleGuestPlan(admission, inventory)};
}
function build(root, guestPlan) {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-go-cuts-'));
  fs.writeFileSync(path.join(stage, 'cuts.json'), JSON.stringify(guestPlan.cuts));
  const before = Object.fromEntries(walk(root).map(file => [file, fs.readFileSync(path.join(root, file), 'utf8')]));
  execFileSync('go', ['run', generator, root, path.join(stage, 'cuts.json'), controls, 'main.go', path.join(stage, 'overlay')], {cwd: root, stdio: ['ignore', 'pipe', 'pipe']});
  execFileSync('go', ['build', `-overlay=${path.join(stage, 'overlay', 'overlay.json')}`, '-o', path.join(stage, 'app'), '.'], {cwd: root, stdio: ['ignore', 'pipe', 'pipe']});
  assert.deepEqual(Object.fromEntries(walk(root).map(file => [file, fs.readFileSync(path.join(root, file), 'utf8')])), before, 'the repository is never modified');
  return stage;
}
function run(stage, guestPlan, args) {
  fs.writeFileSync(path.join(stage, 'module-plan.json'), JSON.stringify(guestPlan));
  const result = spawnSync(path.join(stage, 'app'), args, {env: {PATH: process.env.PATH, WORLDS_MODULE_PLAN: path.join(stage, 'module-plan.json'), WORLDS_MODULE_AUDIT: path.join(stage, 'module-audit.json')}, encoding: 'utf8'});
  return {status: result.status, stdout: result.stdout, audit: validateModuleGuestAudit(JSON.parse(fs.readFileSync(path.join(stage, 'module-audit.json'), 'utf8')))};
}

test('the Go installer answers the anchored calls from their ports and leaves the source untouched', {skip: !go, timeout: 300_000}, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-go-fixture-'));
  fs.cpSync(fixture, root, {recursive: true});
  const {inventory, admission, guestPlan} = world(root, [
    {name: 'Charge', operation: 'Charge', port: 'payments', outcomes: [{kind: 'return', value: {id: 'ch_1', amount: 250}, committed: true, ticks: 0}]},
    {name: 'Gateway', operation: 'Refund', port: 'refunds', outcomes: [{kind: 'throw', error: 'refund window closed', ambiguity: 'clear-failure', ticks: 0}]},
  ]);
  const stage = build(root, guestPlan);
  const {status, stdout, audit} = run(stage, guestPlan, ['250']);
  assert.equal(stdout, 'charged ch_1 for 250\nrefund failed: refund window closed\n');
  assert.equal(status, 3);
  assert.deepEqual(audit.installed.map(item => [item.sites, item.method]), [[1, 'call-site-rewrite'], [1, 'call-site-rewrite']]);
  const receipt = sealModuleTierReceipt({admission, inventory, guestAudit: audit});
  assert.deepEqual(receipt.cuts.map(cut => [cut.mechanism, cut.installed, cut.calls, cut.unused.length, cut.unexpected.length]), [['build-overlay', true, 1, 0, 0], ['build-overlay', true, 1, 0, 0]]);
  // Without the world's environment the same binary only passes through to the guest, which then answers nothing.
  const plain = spawnSync(path.join(stage, 'app'), ['5'], {env: {PATH: process.env.PATH}, encoding: 'utf8'});
  assert.match(plain.stdout, /charge failed:/);
});

test('a call of a cut symbol outside its anchors is an escape, and an anchor without a call refuses the cut', {skip: !go, timeout: 300_000}, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-go-fixture-'));
  fs.cpSync(fixture, root, {recursive: true});
  const {inventory, admission, guestPlan} = world(root, [{name: 'Charge', operation: 'Charge', port: 'payments', outcomes: [{kind: 'return', value: {id: 'ch_1', amount: 7}, committed: true, ticks: 0}]}]);
  // A second call the anchors do not name (added after discovery): it runs for real and is counted.
  const main = fs.readFileSync(path.join(root, 'main.go'), 'utf8').replace('\tos.Exit(checkout', '\tif len(os.Args) > 2 {\n\t\t_, _ = pay.Charge(1, "usd")\n\t}\n\tos.Exit(checkout');
  fs.writeFileSync(path.join(root, 'main.go'), main);
  const stage = build(root, guestPlan);
  const {audit} = run(stage, guestPlan, ['7', 'again']);
  const receipt = sealModuleTierReceipt({admission, inventory, guestAudit: audit});
  assert.deepEqual(receipt.cuts.map(cut => [cut.installed, cut.calls]), [[true, 1]]);
  assert.deepEqual(receipt.escapes.map(item => [item.coordinate.exportName, item.disposition, item.attempts]), [['Charge', 'uncontrolled', 1]]);

  const moved = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-go-fixture-'));
  fs.cpSync(fixture, moved, {recursive: true});
  const shifted = world(moved, [{name: 'Charge', operation: 'Charge', port: 'payments', outcomes: [{kind: 'return', value: {id: 'ch_1', amount: 7}, committed: true, ticks: 0}]}]);
  fs.writeFileSync(path.join(moved, 'main.go'), fs.readFileSync(path.join(moved, 'main.go'), 'utf8').replace('func (c checkout) run', '// moved\nfunc (c checkout) run'));
  const refusedStage = build(moved, shifted.guestPlan);
  const refused = run(refusedStage, shifted.guestPlan, ['7']);
  assert.match(refused.audit.refused[0].reason, /has no call of example.com\/shop\/pay.Charge/);
  assert.deepEqual(sealModuleTierReceipt({admission: shifted.admission, inventory: shifted.inventory, guestAudit: refused.audit}).cuts.map(cut => cut.installed), [false]);
});
