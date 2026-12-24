import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {admitModuleWorldPlan} from '@thewrkr/worlds-contracts/module-adapter';
import {rebindModuleWorld, validateModuleWorldEvidence} from '@thewrkr/worlds-contracts/module-world';
import {discoverModuleBoundaries, moduleAdapterRegistry} from '@thewrkr/worlds-intake/module/module-world-discovery';
import {moduleWorldConfiguration, observeModuleWorld} from '@thewrkr/worlds-worker/module/module-world-runtime';

/**
 * The Python installer, guest and observer on the local interpreter, without
 * a container: the same files and environment the module world gives a
 * materialized image. Docker end to end lives in module-world-e2e.test.mjs.
 */
const guest = fileURLToPath(new URL('../src/module-guests/python/', import.meta.url));
const python = spawnSync('python3', ['--version']).status === 0;
const files = {
  'app/__init__.py': '',
  'app/db.py': 'raise RuntimeError("the real database module must never load in this world")\n',
  'app/mailer.py': 'def send(to):\n    return "real:" + to\n',
  'app/orders.py': [
    'from app.db import client',
    'import app.mailer as mailer',
    'from .mailer import send as real_send',
    '',
    '',
    'async def place_order(sku):',
    '    row = await client.insert({"sku": sku})',
    '    user = client.users.find(row["id"])',
    '    return {"id": row["id"], "user": user, "mail": mailer.send("ops"), "real": real_send("x")}',
    '',
    '',
    'def leaky(sku):',
    '    import app.db',
    '    return client.insert({"sku": sku})',
    '',
  ].join('\n'),
};

function repository() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-module-python-'));
  for (const [file, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, file)), {recursive: true}); fs.writeFileSync(path.join(root, file), text); }
  return {root, source: {files: Object.keys(files).sort(), read: file => fs.readFileSync(path.join(root, file))}};
}
const discover = (source, symbol = 'place_order') => discoverModuleBoundaries({repository: 'fixture', revision: 'a'.repeat(40), entryPath: 'app/orders.py', symbol, source});
const answer = (mode, value, ticks = 0) => ({mode, outcomes: [{kind: 'return', value, committed: true, ticks}]});
function plan(inventory, ports) {
  const client = inventory.candidates.find(candidate => candidate.coordinate.exportName === 'client');
  const send = inventory.candidates.find(candidate => candidate.coordinate.exportName === 'send' && candidate.coordinate.specifier === 'app.mailer');
  return {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: {arguments: ['A-1'], argv: [], env: {}, stdin: null, files: []},
    cuts: [{candidateId: client.id, operations: client.operations, capabilities: ['respond'], controlId: 'db'}, {candidateId: send.id, operations: ['$call'], capabilities: ['respond'], controlId: 'mail'}],
    controls: {schemaVersion: 1, ports: ports ?? [{id: 'db', kind: 'boundary', operations: {insert: answer('async', {id: 7}, 1), 'users.find': answer('sync', 'ada')}}, {id: 'mail', kind: 'boundary', operations: {$call: answer('sync', 'queued')}}]},
    networkModels: [], clock: null, randomSeed: null};
}
function run(root, discovered, admission, symbol = 'place_order') {
  const world = path.join(root, '.world');
  fs.mkdirSync(world, {recursive: true});
  const configuration = moduleWorldConfiguration({admission, inventory: discovered.inventory, bindings: discovered.bindings, workdir: root});
  configuration.auditPath = path.join(world, 'audit.json');
  fs.writeFileSync(path.join(world, 'world.json'), JSON.stringify(configuration));
  const result = spawnSync('python3', [path.join(guest, 'worlds_module_runner.py'), root, 'app/orders.py', symbol], {cwd: root, encoding: 'utf8', env: {...process.env, PYTHONPATH: guest, PYTHONDONTWRITEBYTECODE: '1', WORLDS_MODULE_WORLD: path.join(world, 'world.json')}});
  assert.equal(result.status, 0, result.stderr);
  return observeModuleWorld({admission, inventory: discovered.inventory, report: fs.readFileSync(configuration.auditPath)});
}

test('the python guest cuts each binding at its importer only, and the receipt follows from its report', {skip: !python && 'python3 is not installed'}, () => {
  const {root, source} = repository();
  const discovered = discover(source);
  const registry = moduleAdapterRegistry();
  const admission = admitModuleWorldPlan(plan(discovered.inventory), discovered.inventory, registry);
  const observed = run(root, discovered, admission);
  assert.deepEqual(observed.observation, {completed: true, value: {id: 7, user: 'ada', mail: 'queued', real: 'real:x'}, error: null}, 'the real app.db never loaded; a binding that is not cut stays real');
  const cut = name => observed.receipt.cuts.find(item => item.candidateId === discovered.inventory.candidates.find(candidate => candidate.coordinate.exportName === name && candidate.coordinate.specifier !== '.mailer').id);
  assert.deepEqual([cut('client').installed, cut('client').calls, cut('client').unused, cut('client').unexpected, cut('client').mechanism, cut('client').basis], [true, 2, [], [], 'module-loader', 'synthetic']);
  assert.deepEqual([cut('send').installed, cut('send').calls, cut('send').unused, cut('send').unexpected], [true, 1, [], []]);
  assert.deepEqual(observed.receipt.escapes, []);
  assert.deepEqual(observed.audit.events.map(event => `${event.controlId}.${event.operation}`), ['db.insert', 'db.users.find', 'mail.$call']);
  const evidence = {kind: 'WorldsModuleWorldEvidence', version: 1, language: 'python', inventory: discovered.inventory, plan: admission.plan, receipt: observed.receipt,
    observation: observed.observation, observationDigest: observed.observationDigest, audit: observed.audit, guest: observed.guest, determinismRuns: 1};
  assert.equal(validateModuleWorldEvidence(evidence, registry).receipt.digest, observed.receipt.digest);
  const forged = structuredClone(evidence);
  forged.audit.unexpected.push({callSequence: 9, completionSequence: 10, stageId: 'execute', causes: [], controlId: 'db', kind: 'boundary', operation: 'drop', argumentDigest: 'a'.repeat(64), argumentShape: 'null', error: 'operation not declared'});
  assert.throws(() => validateModuleWorldEvidence(forged, registry), /receipt differs from what the guest report proves/u);
});

test('an undeclared call and an unused outcome stay on the cut receipt', {skip: !python && 'python3 is not installed'}, () => {
  const {root, source} = repository();
  const discovered = discover(source);
  const reviewed = plan(discovered.inventory, [{id: 'db', kind: 'boundary', operations: {insert: {mode: 'async', outcomes: [{kind: 'return', value: {id: 7}, committed: true, ticks: 0}, {kind: 'return', value: {id: 8}, committed: true, ticks: 0}]}}}, {id: 'mail', kind: 'boundary', operations: {$call: answer('sync', 'queued')}}]);
  reviewed.cuts[0].operations = ['insert'];
  const admission = admitModuleWorldPlan(reviewed, discovered.inventory, moduleAdapterRegistry());
  const observed = run(root, discovered, admission);
  assert.equal(observed.observation.completed, false);
  const db = observed.receipt.cuts.find(cut => cut.candidateId === reviewed.cuts[0].candidateId);
  assert.deepEqual(db.unused, [{operation: 'insert', remaining: 1}]);
  assert.deepEqual(db.unexpected, [{operation: 'users.find', reason: 'operation not declared', count: 1}]);
});

test('an importer that reaches a cut module by another binding is an escape', {skip: !python && 'python3 is not installed'}, () => {
  const {root, source} = repository();
  const discovered = discover(source, 'leaky');
  const client = discovered.inventory.candidates.find(candidate => candidate.coordinate.exportName === 'client');
  const admission = admitModuleWorldPlan({kind: 'WorldsWorldPlan', version: 1, inventoryDigest: discovered.inventory.digest, inputs: {arguments: ['A-1'], argv: [], env: {}, stdin: null, files: []},
    cuts: [{candidateId: client.id, operations: ['insert'], capabilities: ['respond'], controlId: 'db'}],
    controls: {schemaVersion: 1, ports: [{id: 'db', kind: 'boundary', operations: {insert: answer('sync', {id: 1})}}]}, networkModels: [], clock: null, randomSeed: null}, discovered.inventory, moduleAdapterRegistry());
  const observed = run(root, discovered, admission, 'leaky');
  assert.equal(observed.observation.completed, false, 'the real module ran and failed');
  assert.match(observed.observation.error, /must never load/u);
  assert.deepEqual(observed.receipt.escapes.map(escape => [escape.coordinate.exportName, escape.disposition, escape.attempts]), [['client', 'uncontrolled', 1]]);
});

test('rebind moves a reviewed world only while every cut binding is unchanged', () => {
  const {source} = repository();
  const base = discover(source);
  const registry = moduleAdapterRegistry();
  const reviewed = plan(base.inventory);
  const same = {files: source.files, read: file => file === 'app/orders.py' ? Buffer.from(`# a comment moves every line\n${files[file]}`) : source.read(file)};
  const moved = discoverModuleBoundaries({repository: 'fixture', revision: 'b'.repeat(40), entryPath: 'app/orders.py', symbol: 'place_order', source: same});
  const rebound = rebindModuleWorld({base: {inventory: base.inventory, plan: reviewed}, candidate: {inventory: moved.inventory}, registry});
  assert.equal(rebound.plan.inventoryDigest, moved.inventory.digest);
  assert.deepEqual(rebound.plan.controls, admitModuleWorldPlan(reviewed, base.inventory, registry).plan.controls, 'controls are exactly as reviewed');
  assert.ok(rebound.evidence.cuts.every(cut => cut.from !== cut.to));
  const changed = {files: source.files, read: file => file === 'app/orders.py' ? Buffer.from(files[file].replace('client.users.find(row["id"])', 'client.users.get(row["id"])')) : source.read(file)};
  const other = discoverModuleBoundaries({repository: 'fixture', revision: 'c'.repeat(40), entryPath: 'app/orders.py', symbol: 'place_order', source: changed});
  assert.throws(() => rebindModuleWorld({base: {inventory: base.inventory, plan: reviewed}, candidate: {inventory: other.inventory}, registry}), /through other operations/u);
  const leaked = {files: source.files, read: file => file === 'app/orders.py' ? Buffer.from(`${files[file]}\nclient = None\n`) : source.read(file)};
  const open = discoverModuleBoundaries({repository: 'fixture', revision: 'd'.repeat(40), entryPath: 'app/orders.py', symbol: 'place_order', source: leaked});
  assert.throws(() => rebindModuleWorld({base: {inventory: base.inventory, plan: reviewed}, candidate: {inventory: open.inventory}, registry}), /no longer exact: reassigned-binding/u);
});
