import {fileURLToPath} from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync, spawnSync} from 'node:child_process';
import {validateModuleAdapterManifest} from '@thewrkr/worlds-contracts/module-adapter';
import {admitModuleTierPlan, moduleGuestPlan, sealModuleTierReceipt, validateModuleGuestAudit} from '@thewrkr/worlds-contracts/module-tier';
import {discoverModuleTierBoundaries} from '@thewrkr/worlds-intake/module/module-tier-discovery';
import {moduleAdapterRegistry} from '@thewrkr/worlds-intake/module/module-world-discovery';
import {jvmModuleAdapter, jvmModuleAgentSources, JVM_MODULE_AGENT_FILE, JVM_MODULE_AGENT_MANIFEST, JVM_MODULE_AGENT_SCRIPT} from '../src/module-tier/jvm.mjs';
const WIN_SKIP = process.platform === 'win32' ? 'needs POSIX symlinks, file modes or process groups (Linux or macOS); skipped on Windows' : false;

/**
 * The JVM module guest end to end on the local JDK (skipped without javac 17
 * or later): the agent built exactly as the builder image builds it, the cli
 * fixture compiled, a plan admitted against its discovered inventory, and
 * the audit the guest left checked by the shared oracle.
 */
const fixtures = fileURLToPath(new URL('../../worlds-intake/test/fixtures/module-world/jvm/', import.meta.url));
const javac = (() => { try { return Number(/javac (\d+)/u.exec(execFileSync('javac', ['-version'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}))?.[1] ?? 0) >= 17; } catch { return false; } })();
const walk = (root, prefix = '') => fs.readdirSync(path.join(root, prefix), {withFileTypes: true}).flatMap(entry => entry.isDirectory() ? walk(root, path.posix.join(prefix, entry.name)) : [path.posix.join(prefix, entry.name)]);

test('the JVM module adapter manifest is a valid E1 manifest for bytecode-redirect', () => {
  const manifest = validateModuleAdapterManifest(jvmModuleAdapter.manifest);
  assert.equal(manifest.mechanism, 'bytecode-redirect');
  assert.deepEqual(manifest.operationModes, ['async', 'sync']);
  for (const code of ['jvm-method-reference', 'jvm-spring-unproven-bean', 'kotlin-extension-call', 'kotlin-suspend-call']) assert.ok(manifest.openFindings.some(finding => finding.code === code), code);
  for (const url of jvmModuleAdapter.implementationFiles) assert.ok(fs.existsSync(url), url.pathname);
});

let built = null;
async function agent() {
  if (built) return built;
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-jvm-module-agent-'));
  for (const item of await jvmModuleAgentSources()) { fs.mkdirSync(path.dirname(path.join(stage, item.path)), {recursive: true}); fs.writeFileSync(path.join(stage, item.path), item.bytes); }
  fs.writeFileSync(path.join(stage, 'manifest.txt'), JVM_MODULE_AGENT_MANIFEST);
  execFileSync('sh', ['-c', `set -e; ${JVM_MODULE_AGENT_SCRIPT}; jar --create --file ${JVM_MODULE_AGENT_FILE} --manifest manifest.txt -C classes . -C resources .`], {cwd: stage, stdio: 'pipe'});
  built = {stage, jar: path.join(stage, JVM_MODULE_AGENT_FILE), classes: {}};
  return built;
}

/** The fixture's classes, compiled once. */
async function classes(fixture) {
  const {stage, classes: compiled} = await agent();
  if (!compiled[fixture]) {
    compiled[fixture] = path.join(stage, `app-${fixture}`);
    execFileSync('javac', ['-d', compiled[fixture], ...walk(path.join(fixtures, fixture)).filter(file => file.endsWith('.java')).map(file => path.join(fixtures, fixture, file))], {stdio: 'pipe'});
  }
  return compiled[fixture];
}

function discovered(fixture = 'cli') {
  const root = path.join(fixtures, fixture);
  return discoverModuleTierBoundaries({repository: 'fixture', revision: 'a'.repeat(40), entryPath: 'src/main/java/com/acme/shop/Main.java', source: {files: walk(root), read: file => fs.readFileSync(path.join(root, file))}});
}
const candidate = (inventory, importer, specifier) => inventory.candidates.find(item => item.coordinate.importer.endsWith(importer) && item.coordinate.specifier === specifier);

function plan(inventory, {chargeMode = 'sync'} = {}) {
  const gateway = candidate(inventory, 'Checkout.java', 'com.acme.pay.PaymentGateway'), ledger = candidate(inventory, 'Checkout.java', 'com.acme.ledger.Ledger');
  const charge = chargeMode === 'sync'
    ? {mode: 'sync', outcomes: [{kind: 'return', value: {id: 'ch_1', status: 'paid', cents: 1200}, committed: true, ticks: 0}, {kind: 'throw', error: 'card declined', ambiguity: 'clear-failure', ticks: 0}, {kind: 'return', value: {id: 'ch_3', status: 'paid', cents: 100}, committed: true, ticks: 0}]}
    : {mode: 'async', outcomes: [{kind: 'return', value: {id: 'ch_1', status: 'paid', cents: 1200}, committed: true, ticks: 0}]};
  return {
    kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: {arguments: [], argv: [], env: {}, stdin: null, files: []},
    cuts: [
      {candidateId: gateway.id, operations: ['charge', 'refund'], capabilities: ['respond'], controlId: 'payments'},
      {candidateId: ledger.id, operations: ['record'], capabilities: ['respond'], controlId: 'ledger'},
    ],
    controls: {schemaVersion: 1, ports: [
      {id: 'payments', kind: 'boundary', operations: {charge, refund: {mode: 'async', outcomes: [{kind: 'return', value: {id: 'rcpt-1', status: 'refunded', cents: 1200}, committed: true, ticks: 2}]}}},
      {id: 'ledger', kind: 'boundary', operations: {record: {mode: 'sync', outcomes: [{kind: 'return', value: 'booked-1', committed: true, ticks: 0}, {kind: 'return', value: 'booked-2', committed: true, ticks: 0}, {kind: 'return', value: 'unused', committed: true, ticks: 0}]}}},
    ]},
    networkModels: [], clock: null, randomSeed: null,
  };
}

async function run(guestPlan, fixture = 'cli') {
  const {jar} = await agent();
  const world = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-jvm-module-world-'));
  const env = {...process.env};
  if (guestPlan) { fs.writeFileSync(path.join(world, 'module-plan.json'), JSON.stringify(guestPlan)); Object.assign(env, {WORLDS_MODULE_PLAN: path.join(world, 'module-plan.json'), WORLDS_MODULE_AUDIT: path.join(world, 'module-audit.json')}); }
  const result = spawnSync('java', [`-javaagent:${jar}`, '-cp', await classes(fixture), 'com.acme.shop.Main'], {env, encoding: 'utf8', timeout: 60_000});
  const auditFile = path.join(world, 'module-audit.json');
  return {...result, audit: fs.existsSync(auditFile) ? JSON.parse(fs.readFileSync(auditFile, 'utf8')) : null, world};
}

test('the JVM guest answers the admitted call sites from their ports and its audit seals the module receipt', { skip: WIN_SKIP || !javac, timeout: 180_000}, async () => {
  const {inventory} = discovered();
  const admission = admitModuleTierPlan(plan(inventory), inventory, moduleAdapterRegistry());
  const guestPlan = moduleGuestPlan(admission, inventory);
  assert.equal(guestPlan.mechanism, 'bytecode-redirect');
  const result = await run(guestPlan);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), ['paid booked-1', '[declined: card declined, paid booked-2]', 'refunded rcpt-1 refunded']);
  const audit = validateModuleGuestAudit(result.audit);
  assert.deepEqual(audit.guest.language, 'jvm');
  assert.deepEqual(audit.refused, []);
  assert.deepEqual(audit.installed.map(item => [item.sites, item.method]).sort(), [[1, 'call-site-redirect'], [2, 'call-site-redirect']]);
  assert.deepEqual(audit.escapes, [], 'every call of a cut operation was an anchored site');
  assert.deepEqual(audit.audit.events.map(event => `${event.controlId}.${event.operation}#${event.attempt} ${event.outcome}`), [
    'payments.charge#1 return', 'ledger.record#1 return', 'payments.charge#2 throw', 'payments.charge#3 return', 'ledger.record#2 return', 'payments.refund#1 return',
  ]);
  assert.deepEqual(audit.audit.unused, [{controlId: 'ledger', operation: 'record', remainingOutcomes: 1}]);
  const receipt = sealModuleTierReceipt({admission, inventory, guestAudit: result.audit});
  assert.deepEqual(receipt.cuts.map(cut => [cut.installed, cut.calls, cut.basis]).sort(), [[true, 2, 'synthetic'], [true, 4, 'synthetic']]);
});

test('the JVM guest refuses a cut whose port mode does not match the signature, and passes through without a plan', { skip: WIN_SKIP || !javac, timeout: 180_000}, async () => {
  const {inventory} = discovered();
  const admission = admitModuleTierPlan(plan(inventory, {chargeMode: 'async'}), inventory, moduleAdapterRegistry());
  const result = await run(moduleGuestPlan(admission, inventory));
  const audit = validateModuleGuestAudit(result.audit);
  const gateway = candidate(inventory, 'Checkout.java', 'com.acme.pay.PaymentGateway');
  assert.deepEqual(audit.refused, [{candidateId: gateway.id, reason: 'the operation charge is async in the plan but its signature is sync'}]);
  assert.match(result.stderr, /REAL STRIPE CHARGE for order-1/u, 'the refused anchored site calls the real gateway');
  assert.deepEqual(audit.escapes, [{coordinate: gateway.coordinate, attempts: 1}], 'and the guest counts that call as an escape');
  const receipt = sealModuleTierReceipt({admission, inventory, guestAudit: result.audit});
  assert.equal(receipt.cuts.find(cut => cut.candidateId === gateway.id).installed, false);

  const plain = await run(null);
  assert.equal(plain.audit, null, 'without the world environment the guest writes nothing');
  assert.match(plain.stderr, /REAL STRIPE CHARGE for order-1/u, 'and installs nothing: the real gateway runs');
});

test('the JVM guest counts every other call of a cut operation as an escape and performs the real call', { skip: WIN_SKIP || !javac, timeout: 180_000}, async () => {
  const {inventory} = discovered('escape');
  const gateway = candidate(inventory, 'Checkout.java', 'com.acme.pay.PaymentGateway');
  assert.equal(gateway.completeness, 'exact');
  assert.deepEqual(gateway.anchors.map(anchor => anchor.startLine), [15], 'discovery anchors only place(); placeFresh() calls on another call\'s result');
  const admission = admitModuleTierPlan({
    kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: {arguments: [], argv: [], env: {}, stdin: null, files: []},
    cuts: [{candidateId: gateway.id, operations: ['charge'], capabilities: ['respond'], controlId: 'payments'}],
    controls: {schemaVersion: 1, ports: [{id: 'payments', kind: 'boundary', operations: {charge: {mode: 'sync', outcomes: [{kind: 'return', value: 'paid order-1', committed: true, ticks: 0}]}}}]},
    networkModels: [], clock: null, randomSeed: null,
  }, inventory, moduleAdapterRegistry());
  const result = await run(moduleGuestPlan(admission, inventory), 'escape');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), ['paid order-1', 'real order-2', 'real order-3', '[real order-4, real order-5]'], 'the anchored call is answered; every other call runs the real code');
  assert.deepEqual(result.stderr.match(/REAL STRIPE CHARGE for order-\d/gu), ['REAL STRIPE CHARGE for order-2', 'REAL STRIPE CHARGE for order-3', 'REAL STRIPE CHARGE for order-4', 'REAL STRIPE CHARGE for order-5']);
  const audit = validateModuleGuestAudit(result.audit);
  assert.deepEqual(audit.refused, []);
  assert.deepEqual(audit.installed, [{candidateId: gateway.id, sites: 1, method: 'call-site-redirect'}]);
  // Checkout.placeFresh (same file, not anchored), Reports.recharge (another class) and the method reference gateway::charge twice.
  assert.deepEqual(audit.escapes, [{coordinate: gateway.coordinate, attempts: 4}]);
  const receipt = sealModuleTierReceipt({admission, inventory, guestAudit: result.audit});
  assert.deepEqual(receipt.escapes, [{coordinate: gateway.coordinate, disposition: 'uncontrolled', attempts: 4, evidenceDigest: null}]);
});
