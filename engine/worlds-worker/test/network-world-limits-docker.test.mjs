// End-to-end proofs, on a real Docker engine, that the network world closes
// the limits it used to name: the gateway is the world's only route, so a
// connection, datagram or ping to an IPv4 or IPv6 address literal, or to a
// gateway port nothing serves, is observed, attributed and refused as an
// escape, by transparent proxy or by the userspace tun router; a Rust program whose roots are compiled in
// (webpki-roots) trusts the world CA, whether they live in the program, in a shared library it loads or in a
// helper it execs, and in a container whose root file system is read-only; a catalogue emulator and recorded
// HTTPS, plain-HTTP and opaque-TLS exchanges answer a real program; and
// calibrations against real providers (HTTPS, a grpc-go gRPC server, a TLS
// queue and a payments sandbox for a declared write) upgrade stand-ins to
// calibrated, while a mismatch and an undeclared write do not.
//
// Opt-in: WORLDS_DOCKER_E2E=1 npm test. It builds the owned protocol
// runtime and one small image per fixture (network needed for the build only).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateWorldExecutionReceipt } from '@thewrkr/worlds-contracts/world-receipt';
import { validateNetworkWorldEvidence, networkCutOutcomes } from '@thewrkr/worlds-contracts/network-world';
import { discoverNetworkBoundaryCandidates, discoverNetworkBoundaryInventory } from '@thewrkr/worlds-intake/network/network-boundary-discovery';
import { DockerBackend } from '@thewrkr/worlds-worker/container/oci';
import { ensureOwnedProtocolRuntime } from '@thewrkr/worlds-worker/core/protocol-runtime';
import { admitNetworkStandIn, admitNetworkWorld, openNetworkWorld, networkWorldEvidence, committedCargoLock } from '@thewrkr/worlds-worker/network/network-world';
import { ratesContract, httpCheckpoint, opaqueCheckpoint, grpcCheckpoint, grpcFrame } from '../../worlds-boundary/test/fixtures/network-world.mjs';
import { persistOpaqueTlsReplayCheckpoint } from '@thewrkr/worlds-boundary/core/opaque-tls-replay-checkpoint-store';
import { persistGrpcReplayCheckpoint } from '@thewrkr/worlds-boundary/grpc/grpc-replay-checkpoint-store';
import { compileProviderContract } from '@thewrkr/worlds-contracts/provider-contract';
import { EmulatorCatalog } from '@thewrkr/worlds-boundary/core/emulator-catalog';
import { createOwnedTlsMaterial } from '@thewrkr/worlds-boundary/core/owned-tls';
import { cutFidelity } from '@thewrkr/worlds-contracts/world-fidelity';
import { SecretStore } from '@thewrkr/worlds-core/core/secrets';
// The calibration probe is part of the wrkr cloud (ee/proof); its cases skip in the open-source runner.
const { runNetworkCalibration } = await import('../../../ee-proof-calibration.mjs').catch(() => ({ runNetworkCalibration: null }));

const enabled = process.env.WORLDS_DOCKER_E2E === '1';
const skip = !enabled && 'set WORLDS_DOCKER_E2E=1 to run against Docker';
const apps = fileURLToPath(new URL('./fixtures/network-world-apps/', import.meta.url));
const KEYS = { 'grpc-replay-checkpoint': randomBytes(32), 'opaque-tls-replay-checkpoint': randomBytes(32), 'domain-simulator-gateway': randomBytes(32) };
const secretStore = { admissionKey: purpose => Buffer.from(KEYS[purpose]) };

/** Commit a fixture app as a repository, so discovery proves its boundaries from source. */
async function committed(root, fixture, entry, extra = []) {
  const repository = join(root, fixture);
  await cp(join(apps, fixture), repository, { recursive: true });
  for (const file of extra) await cp(join(apps, file), join(repository, file));
  const git = (...args) => execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', fixture);
  const source = { repository, revision: git('rev-parse', 'HEAD') };
  return { source, inventory: discoverNetworkBoundaryInventory({ ...source, entry: { path: entry, symbol: null } }) };
}

/** Run `image` once inside an opened world and return its output and the world's validated outcomes. */
async function runInWorld({ backend, admitted, image, runtime, networkWorld, source, t, routeMechanisms, keys = { secretStore }, command = [], readOnly = false, bindPrograms = true }) {
  const id = randomUUID(), network = `pw-e2e-${id}`, owner = { label: 'dev.worlds.e2e', value: id }, app = `pw-e2e-app-${id}`;
  await backend.run(['network', 'create', '--internal', '--label', `${owner.label}=${owner.value}`, network]);
  let world;
  try {
    const imageEnv = JSON.parse(await backend.run(['image', 'inspect', '--format', '{{json .Config.Env}}', image])) ?? [];
    world = await openNetworkWorld({ backend, admitted, network, owner, name: `pw-e2e-gw-${id}`, runtime: await ensureOwnedProtocolRuntime({ backend }), applicationImage: image, applicationRuntime: runtime, imageEnv, cargoLock: source ? committedCargoLock(source) : null, keys, readyTimeoutMs: 300_000, ...(routeMechanisms ? { routeMechanisms } : {}) });
    // The negative control drops the world's copies of the programs that carry compiled-in roots.
    const copies = new Set((world.trust.compiledRoots ?? []).map(program => program.path));
    const createArguments = [];
    for (let index = 0; index < world.createArguments.length; index++) {
      const mount = world.createArguments[index + 1] ?? '';
      if (!bindPrograms && world.createArguments[index] === '--mount' && mount.startsWith('type=bind,') && copies.has(/,dst=([^,]+)/u.exec(mount)?.[1])) { index++; continue; }
      createArguments.push(world.createArguments[index]);
    }
    await backend.run(['create', '--name', app, '--network', world.networkMode, '--label', `${owner.label}=${owner.value}`, ...createArguments, ...(readOnly ? ['--read-only'] : []), '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '512m', image, ...command]);
    await world.prepare(app);
    await backend.run(['start', '--attach', app], { timeout: 180_000 });
    const output = await backend.run(['logs', app], { includeStderr: true });
    const evidence = networkWorldEvidence({ admitted, events: await world.collect(), trust: world.trust });
    assert.equal(validateWorldExecutionReceipt(evidence.receipt, admitted.admission).digest, evidence.receipt.digest);
    const outcomes = networkCutOutcomes(validateNetworkWorldEvidence(evidence, networkWorld), Date.now());
    t.diagnostic(`escapes=${evidence.receipt.escapes.map(escape => `${escape.coordinate.protocol}:${escape.coordinate.authority}`).join(',')}; route=${world.trust.route}`);
    return { output, evidence, outcomes, trust: world.trust };
  } finally {
    try { await backend.run(['rm', '-f', app]); } catch {}
    try { await world?.close(); } finally { await backend.run(['network', 'rm', network]); }
  }
}

/** The escapes program, committed, and a world that cuts only its rates API. */
async function escapesWorld(t) {
  const root = await mkdtemp(join(tmpdir(), 'pw-route-e2e-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const image = execFileSync('docker', ['build', '-q', '-t', 'pw-netapp-node-escapes', join(apps, 'node-escapes')], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
  const { source, inventory } = await committed(root, 'node-escapes', 'index.mjs');
  return { image, ...ratesWorld({ source, inventory, name: 'rates-route' }) };
}

/** Every crossing the escapes program attempts is observed, attributed, refused and a gap, whichever mechanism took it. */
async function assertEveryCrossingObserved({ output, evidence, outcomes, trust }, mechanism) {
  assert.deepEqual([trust.route, trust.routeMechanism, trust.findings], ['gateway-only-route', mechanism, []]);
  assert.match(output, /RATES 200 \{"base":"EUR","quote":"USD","rate":1\.1\}/, output);
  for (const label of ['TLS-LITERAL', 'HTTP-LITERAL', 'TCP-LITERAL', 'TLS6-LITERAL', 'TCP6-LITERAL', 'GATEWAY-TCP-UNSERVED', 'PING-LITERAL', 'PING6-LITERAL']) assert.match(output, new RegExp(`${label} REFUSED`), output);
  // A resolver of the program's own choosing, over IPv4 or IPv6, is answered by the world's DNS: the name still leads only to the gateway.
  const gateway = output.match(/OWN-RESOLVER (\d+\.\d+\.\d+\.\d+)/)?.[1];
  assert.ok(gateway, output);
  assert.match(output, new RegExp(`OWN-RESOLVER6 ${gateway.replaceAll('.', '\\.')}`), output);
  assert.deepEqual(outcomes.cuts.map(cut => [cut.satisfied, cut.fidelity.label]), [[true, 'simulated']]);
  const escapes = evidence.receipt.escapes.map(escape => [escape.coordinate.protocol, escape.coordinate.authority, escape.disposition]);
  for (const expected of [['tls', '203.0.113.7:443'], ['http', '198.51.100.9:8080'], ['tcp', '192.0.2.44:5432'], ['udp', '192.0.2.1:123'],
    ['tls', '[2001:db8::7]:443'], ['tcp', '[2001:db8::44]:5432'], ['udp', '[2001:db8::1]:123'], ['icmp', '203.0.113.7:8'], ['icmp', '[2001:db8::7]:128'],
    ['tcp', `${gateway}:9999`], ['udp', `${gateway}:9999`]])
    assert.ok(escapes.some(escape => JSON.stringify(escape) === JSON.stringify([...expected, 'denied'])), `${JSON.stringify(expected)} in ${JSON.stringify(escapes)}`);
  assert.ok(!escapes.some(([protocol, authority]) => protocol === 'dns' || authority.endsWith(':53')), JSON.stringify(escapes));
  for (const authority of ['203.0.113.7:443', '[2001:db8::7]:443', '203.0.113.7:8', `${gateway}:9999`]) assert.ok(outcomes.gaps.some(gap => gap.coordinate.authority === authority && gap.code === 'network-escape'), authority);
  assert.match(outcomes.gaps.find(gap => gap.coordinate.protocol === 'icmp' && gap.coordinate.authority === '203.0.113.7:8').detail, /ICMP type 8 message/);
}

test('the gateway is the world\'s only route: address literals, pings and unserved gateway ports are observed, attributed and refused', { skip, timeout: 1_800_000 }, async t => {
  const backend = new DockerBackend({ timeoutMs: 900_000 });
  const { image, networkWorld, admitted } = await escapesWorld(t);
  await assertEveryCrossingObserved(await runInWorld({ backend, admitted, image, runtime: 'node', networkWorld, t }), 'tproxy');
});

test('without a transparent proxy the world routes every crossing through its userspace tun router, and still observes each', { skip, timeout: 1_800_000 }, async t => {
  const backend = new DockerBackend({ timeoutMs: 900_000 });
  const { image, networkWorld, admitted } = await escapesWorld(t);
  await assertEveryCrossingObserved(await runInWorld({ backend, admitted, image, runtime: 'node', networkWorld, t, routeMechanisms: ['tun'] }), 'tun');
});

test('a host with neither a transparent proxy nor a tun device names the unobserved address egress', { skip, timeout: 1_800_000 }, async t => {
  const backend = new DockerBackend({ timeoutMs: 900_000 });
  const { image, networkWorld, admitted } = await escapesWorld(t);
  const { output, evidence, outcomes, trust } = await runInWorld({ backend, admitted, image, runtime: 'node', networkWorld, t, routeMechanisms: [] });
  assert.equal(trust.route, 'unavailable');
  assert.deepEqual(trust.findings.map(finding => finding.code), ['address-egress-unobserved']);
  assert.match(trust.findings[0].detail, /no-route-mechanism/);
  // Names still lead only to the gateway, so the admitted API is answered; the literal crossings fail and are not seen.
  assert.match(output, /RATES 200/, output);
  assert.match(output, /TLS-LITERAL REFUSED/, output);
  assert.deepEqual(evidence.receipt.escapes.filter(escape => /^(?:\d|\[)/u.test(escape.coordinate.authority)), []);
  assert.deepEqual(outcomes.trustFindings.map(finding => finding.code), ['address-egress-unobserved']);
});

/** A plan cutting the rates API with a state machine, for a committed fixture. */
function ratesWorld({ source, inventory, name }) {
  const rates = inventory.candidates.find(item => item.coordinate.authority === 'api.rates.example.com:443');
  const contract = ratesContract({ name });
  const plan = { kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: { arguments: [], argv: [], env: {}, stdin: null, files: [] }, cuts: [{ candidateId: rates.id, operations: ['/v1/rates'], capabilities: ['respond'], controlId: 'rates' }], controls: null, networkModels: [{ id: 'rates', kind: 'state-machine', reference: contract.digest }], clock: null, randomSeed: null };
  const networkWorld = { inventory, plan, stateMachines: { [contract.digest]: contract } };
  return { networkWorld, admitted: admitNetworkWorld({ source, networkWorld, repositoryIntake: { discoverNetworkBoundaryCandidates }, capabilities: {} }) };
}

test('a Rust program with webpki-roots compiled in trusts the world CA through a substituted root', { skip, timeout: 1_800_000 }, async t => {
  const backend = new DockerBackend({ timeoutMs: 1_200_000 });
  const root = await mkdtemp(join(tmpdir(), 'pw-webpki-e2e-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const image = execFileSync('docker', ['build', '-q', '-t', 'pw-netapp-rust-webpki', join(apps, 'rust-webpki')], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
  const { source, inventory } = await committed(root, 'rust-webpki', 'main.rs');
  assert.match(committedCargoLock(source), /name = "webpki-roots"/);
  const { networkWorld, admitted } = ratesWorld({ source, inventory, name: 'rates-webpki' });
  const { output, evidence, outcomes, trust } = await runInWorld({ backend, admitted, image, runtime: 'rust', networkWorld, source, t });
  assert.match(output, /RATES 200 \{"base":"EUR","quote":"USD","rate":1\.1\}/, output);
  assert.match(output, /ESCAPE-REFUSED/, output);
  assert.deepEqual(trust.findings, []);
  assert.ok(trust.mechanisms.includes('compiled-root-substitution'));
  assert.equal(trust.compiledRoots.length, 1);
  assert.deepEqual([trust.compiledRoots[0].path, trust.compiledRoots[0].role], ['/rates', 'entry']);
  assert.equal(trust.compiledRoots[0].displaced, 'C=US, O=Amazon, CN=Amazon Root CA 1');
  assert.notEqual(trust.compiledRoots[0].before, trust.compiledRoots[0].after);
  assert.deepEqual(outcomes.cuts.map(cut => [cut.satisfied, cut.fidelity.label]), [[true, 'simulated']]);
  assert.ok(evidence.receipt.escapes.some(escape => escape.coordinate.authority === 'telemetry.vendor.example.io:443'));
  // Negative control: the very same program, without the world's copy, cannot trust the world CA.
  const control = await runInWorld({ backend, admitted, image, runtime: 'rust', networkWorld, source, t, bindPrograms: false });
  assert.match(control.output, /RATES-ERROR/, control.output);
  t.diagnostic(`displaced ${trust.compiledRoots[0].displaced}: ${trust.compiledRoots[0].before} -> ${trust.compiledRoots[0].after}`);
});

test('a Rust program in a container with a read-only root file system trusts the world CA through its bound world copy', { skip, timeout: 1_800_000 }, async t => {
  const backend = new DockerBackend({ timeoutMs: 1_200_000 });
  const root = await mkdtemp(join(tmpdir(), 'pw-webpki-ro-e2e-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const image = execFileSync('docker', ['build', '-q', '-t', 'pw-netapp-rust-webpki', join(apps, 'rust-webpki')], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
  const { source, inventory } = await committed(root, 'rust-webpki', 'main.rs');
  const { networkWorld, admitted } = ratesWorld({ source, inventory, name: 'rates-webpki-ro' });
  const { output, outcomes, trust } = await runInWorld({ backend, admitted, image, runtime: 'rust', networkWorld, source, t, readOnly: true });
  assert.match(output, /RATES 200 \{"base":"EUR","quote":"USD","rate":1\.1\}/, output);
  assert.match(output, /ESCAPE-REFUSED/, output);
  assert.deepEqual(trust.findings, []);
  assert.deepEqual(trust.compiledRoots.map(program => [program.path, program.role]), [['/rates', 'entry']]);
  assert.deepEqual(outcomes.cuts.map(cut => [cut.satisfied, cut.fidelity.label]), [[true, 'simulated']]);
  // Negative control: in the same read-only container without the world copy the program cannot trust the world CA.
  const control = await runInWorld({ backend, admitted, image, runtime: 'rust', networkWorld, source, t, readOnly: true, bindPrograms: false });
  assert.match(control.output, /RATES-ERROR/, control.output);
});

test('roots compiled into a shared library the program loads, or into a helper it execs, are substituted in their world copies', { skip, timeout: 1_800_000 }, async t => {
  const backend = new DockerBackend({ timeoutMs: 1_200_000 });
  const root = await mkdtemp(join(tmpdir(), 'pw-webpki-split-e2e-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const image = execFileSync('docker', ['build', '-q', '-t', 'pw-netapp-rust-trust-split', join(apps, 'rust-trust-split')], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
  const { source, inventory } = await committed(root, 'rust-trust-split', 'rates/main.rs');
  const { networkWorld, admitted } = ratesWorld({ source, inventory, name: 'rates-split' });
  for (const mode of ['library', 'helper']) {
    const { output, evidence, outcomes, trust } = await runInWorld({ backend, admitted, image, runtime: 'rust', networkWorld, source, t, command: [mode] });
    assert.match(output, /RATES 200 \{"base":"EUR","quote":"USD","rate":1\.1\}/, `${mode}: ${output}`);
    assert.match(output, /ESCAPE-REFUSED/, output);
    assert.deepEqual(trust.findings, []);
    // The entry carries no root; the library it dlopens and the helper it execs each do, and each has its own world copy.
    assert.deepEqual(trust.compiledRoots.map(program => [program.path, program.role, program.displaced]), [
      ['/usr/local/lib/rates/librates_tls.so', 'shared-object', 'C=US, O=Amazon, CN=Amazon Root CA 1'],
      ['/usr/local/libexec/rates/rates-fetch', 'executable', 'C=US, O=Amazon, CN=Amazon Root CA 1']]);
    for (const program of trust.compiledRoots) assert.notEqual(program.before, program.after);
    assert.deepEqual(outcomes.cuts.map(cut => [cut.satisfied, cut.fidelity.label]), [[true, 'simulated']]);
    assert.ok(evidence.receipt.escapes.some(escape => escape.coordinate.authority === 'telemetry.vendor.example.io:443'));
    // Negative control: without the world copies the library and the helper cannot trust the world CA.
    const control = await runInWorld({ backend, admitted, image, runtime: 'rust', networkWorld, source, t, command: [mode], bindPrograms: false });
    assert.match(control.output, /RATES-ERROR/, `${mode}: ${control.output}`);
    t.diagnostic(`${mode}: ${trust.compiledRoots.map(program => `${program.path} ${program.before} -> ${program.after}`).join('; ')}`);
  }
});

/** A catalogue emulator of the rates API, validated by the real catalogue. */
async function ratesEmulator(directory) {
  const catalog = new EmulatorCatalog({ directory });
  const responses = { '200': { description: 'Rates', content: { 'application/json': { schema: { type: 'object' } } } } };
  const row = { base: 'EUR', quote: 'USD', rate: 1.1 };
  const ensured = await catalog.ensure({ source: { kind: 'openapi', input: {
    document: { openapi: '3.1.0', info: { title: 'Rates', version: '1' }, paths: { '/v1/rates': { get: { operationId: 'getRates', responses } } } },
    providerId: 'rates', name: 'rates-emulator', selectedOperationIds: ['getRates'], entities: [{ id: 'rates' }], seed: { rates: { EUR: row } },
    stateBindings: { getRates: { response: { status: 200, body: { $lookup: { entity: 'rates', key: { $literal: 'EUR' } } } } } },
  } }, checks: [{ id: 'eur', providerId: 'rates', method: 'GET', path: '/v1/rates', expect: { status: 200, body: row, entities: { rates: { EUR: row } } } }] });
  assert.equal(ensured.admitted, true);
  return { modelId: ensured.model.modelId, emulatorCatalog: { get: id => catalog.get(id), list: () => catalog.modelIds() } };
}
const plainPlan = (inventory, cuts, networkModels) => ({ kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: { arguments: [], argv: [], env: {}, stdin: null, files: [] }, cuts, controls: null, networkModels, clock: null, randomSeed: null });

test('a catalogue emulator and recorded HTTPS, plain-HTTP and opaque-TLS exchanges answer a real program', { skip, timeout: 1_800_000 }, async t => {
  const backend = new DockerBackend({ timeoutMs: 900_000 });
  const root = await mkdtemp(join(tmpdir(), 'pw-standins-e2e-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const image = execFileSync('docker', ['build', '-q', '-t', 'pw-netapp-node-replays', join(apps, 'node-replays')], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
  const { source, inventory } = await committed(root, 'node-replays', 'index.mjs');
  const candidate = authority => { const found = inventory.candidates.find(item => item.coordinate.authority === authority); assert.ok(found, `${authority} in ${JSON.stringify(inventory.candidates.map(item => item.coordinate))}`); return found; };
  const rates = candidate('api.rates.example.com:443'), pay = candidate('api.pay.example.com:443'), archive = candidate('archive.example.net:8081'), queue = candidate('queue.example.com:443');
  assert.deepEqual([archive.coordinate.protocol, queue.coordinate.protocol, queue.operations], ['http', 'tls', ['*']]);
  const { modelId, emulatorCatalog } = await ratesEmulator(join(root, 'catalog'));
  const checkpointDirectory = join(root, 'checkpoints');
  const payment = await httpCheckpoint({ directory: checkpointDirectory, hostname: 'api.pay.example.com' });
  const archived = await httpCheckpoint({ directory: checkpointDirectory, hostname: 'archive.example.net', origin: 'http://archive.example.net:8081', method: 'GET', path: '/v1/archive', requestBody: '', status: 200, responseBody: '{"archived":3}', boundaryId: 'archive' });
  const queued = opaqueCheckpoint({ key: KEYS['opaque-tls-replay-checkpoint'], authority: 'queue.example.com', request: Buffer.from('PUBLISH charges 5\n'), response: Buffer.from('ACK 1\n') });
  persistOpaqueTlsReplayCheckpoint({ directory: checkpointDirectory, checkpoint: queued, key: Buffer.from(KEYS['opaque-tls-replay-checkpoint']) });
  const plan = plainPlan(inventory, [
    { candidateId: rates.id, operations: ['/v1/rates'], capabilities: ['respond'], controlId: 'rates' },
    { candidateId: pay.id, operations: ['/v1/charges'], capabilities: ['respond'], controlId: 'pay' },
    { candidateId: archive.id, operations: ['/v1/archive'], capabilities: ['respond'], controlId: 'archive' },
    { candidateId: queue.id, operations: ['*'], capabilities: ['respond'], controlId: 'queue' },
  ], [{ id: 'rates', kind: 'emulator', reference: modelId }, { id: 'pay', kind: 'replay', reference: payment.digest }, { id: 'archive', kind: 'replay', reference: archived.digest }, { id: 'queue', kind: 'replay', reference: queued.digest }]);
  const networkWorld = { inventory, plan };
  const admitted = admitNetworkWorld({ source, networkWorld, repositoryIntake: { discoverNetworkBoundaryCandidates }, capabilities: { checkpointDirectory, secretStore, emulatorCatalog } });
  assert.deepEqual(admitted.routes.map(route => [route.hostname, route.basis]).sort(), [['api.pay.example.com', 'replay'], ['api.rates.example.com', 'emulator'], ['archive.example.net', 'replay'], ['queue.example.com', 'replay']]);
  const { output, evidence, outcomes } = await runInWorld({ backend, admitted, image, runtime: 'node', networkWorld, t });
  assert.match(output, /RATES 200 \{"base":"EUR","quote":"USD","rate":1\.1\}/, output);
  assert.match(output, /PAY 201 \{"id":"ch_1","status":"succeeded"\}/, output);
  assert.match(output, /ARCHIVE 200 \{"archived":3\}/, output);
  assert.match(output, /QUEUE "ACK 1\\n"/, output);
  for (const cut of evidence.receipt.cuts) {
    assert.equal(cut.installed, true); assert.ok(cut.calls >= 1, cut.candidateId);
    assert.deepEqual([cut.unused, cut.unexpected], [[], []], cut.candidateId);
    assert.deepEqual(cutFidelity(cut, Date.now()), { boundary: 'simulated', label: 'simulated' });
  }
  assert.ok(outcomes.cuts.every(cut => cut.satisfied));
  assert.deepEqual(evidence.receipt.escapes, []);
});

test('a calibration against the real provider upgrades a catalogue emulator from simulated to calibrated', { skip, timeout: 1_800_000 }, async t => {
  const backend = new DockerBackend({ timeoutMs: 900_000 });
  const root = await mkdtemp(join(tmpdir(), 'pw-calibration-e2e-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  // The customer's real provider, with its own CA, reachable from the worker host only.
  const providerImage = execFileSync('docker', ['build', '-q', '-t', 'pw-real-rates', join(apps, 'real-rates')], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
  const tls = await createOwnedTlsMaterial({ directory: join(root, 'real-tls'), worldId: 'real-rates', hostnames: ['api.rates.example.com'] });
  const token = `rates_live_${randomUUID()}`, provider = `pw-e2e-real-rates-${randomUUID()}`;
  await backend.run(['create', '--name', provider, '--label', 'dev.worlds.e2e=calibration', '--publish', '127.0.0.1::8443', '--env', `RATES_TOKEN=${token}`, providerImage]);
  t.after(async () => { try { await backend.run(['rm', '-f', provider]); } catch {} });
  const staged = join(root, 'tls-stage');
  await mkdir(staged, { recursive: true });
  await cp(tls.certPath, join(staged, 'cert.pem')); await cp(tls.keyPath, join(staged, 'key.pem'));
  await backend.run(['cp', `${staged}/.`, `${provider}:/tls`]);
  await backend.run(['start', provider]);
  for (let attempt = 0; !/REAL-RATES-READY/.test(await backend.run(['logs', provider], { includeStderr: true })); attempt++) { assert.ok(attempt < 100, 'real provider ready'); await new Promise(resolve => setTimeout(resolve, 100)); }
  const port = Number((await backend.run(['port', provider, '8443/tcp'])).trim().split(':').pop());
  const lookup = (_host, options, callback) => options?.all ? callback(null, [{ address: '127.0.0.1', family: 4 }]) : callback(null, '127.0.0.1', 4);
  // The customer's credential lives only in the host SecretStore.
  const store = new SecretStore({ directory: join(root, 'secrets'), key: randomBytes(32) });
  t.after(() => store.close());
  const scope = { namespace: 'network-calibration', tenant: 'acme' };
  const reference = store.put({ name: 'rates-token', value: token, scope });
  const { modelId, emulatorCatalog } = await ratesEmulator(join(root, 'catalog'));
  const capabilities = { networkCalibration: { enabled: true, ceiling: { requests: 4, responseBytes: 65536 } }, calibrationDirectory: join(root, 'calibrations'), secretStore: store, emulatorCatalog, realTransport: { lookup, port, ca: await readFile(tls.caPath, 'utf8') } };
  const receipt = await runNetworkCalibration({ capabilities, admitStandIn: standIn => admitNetworkStandIn({ ...standIn, capabilities }), request: {
    kind: 'WorldsNetworkCalibrationRequest', version: 1, subject: { protocol: 'https', authority: 'api.rates.example.com:443', model: 'emulator', reference: modelId },
    cases: [{ id: 'quote', method: 'GET', path: '/v1/rates', compare: 'shape' }, { id: 'quote-eur', method: 'GET', path: '/v1/rates?base=EUR', compare: 'status' }],
    credential: { reference, scope, header: 'authorization', scheme: 'Bearer' }, maxAgeHours: 24, budget: { requests: 2, responseBytes: 4096, timeoutMs: 5000 } } });
  assert.equal(receipt.status, 'calibrated', JSON.stringify(receipt.cases));
  assert.doesNotMatch(JSON.stringify(receipt), new RegExp(`${token}|${reference}`));
  // A world whose rates cut is that emulator now claims the calibration, and the receipt says calibrated.
  const image = execFileSync('docker', ['build', '-q', '-t', 'pw-netapp-node', join(apps, 'node')], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
  const { source, inventory } = await committed(root, 'node', 'index.mjs');
  const rates = inventory.candidates.find(item => item.coordinate.authority === 'api.rates.example.com:443');
  const networkWorld = { inventory, plan: plainPlan(inventory, [{ candidateId: rates.id, operations: ['/v1/rates'], capabilities: ['respond'], controlId: 'rates' }], [{ id: 'rates', kind: 'emulator', reference: modelId }]) };
  const admitted = admitNetworkWorld({ source, networkWorld, repositoryIntake: { discoverNetworkBoundaryCandidates }, capabilities });
  assert.equal(admitted.routes[0].calibration.digest, receipt.digest);
  const { output, evidence, outcomes } = await runInWorld({ backend, admitted, image, runtime: 'node', networkWorld, t });
  assert.match(output, /RATES 200 \{"base":"EUR","quote":"USD","rate":1\.1\}/, output);
  assert.deepEqual(evidence.receipt.cuts[0].calibration, { receiptDigest: receipt.digest, validUntil: receipt.validUntil });
  assert.deepEqual(evidence.calibrations.map(item => item.digest), [receipt.digest]);
  assert.deepEqual(outcomes.cuts.map(cut => [cut.basis, cut.satisfied, cut.fidelity.label]), [['emulator', true, 'calibrated']]);
  t.diagnostic(`calibration ${receipt.digest} valid until ${receipt.validUntil}: ${receipt.cases.map(item => `${item.id}=${item.status}`).join(', ')}`);
});

test('calibrations of a gRPC replay, an opaque-TLS replay and a declared sandbox write against real providers upgrade those cuts to calibrated', { skip, timeout: 1_800_000 }, async t => {
  const backend = new DockerBackend({ timeoutMs: 900_000 });
  const root = await mkdtemp(join(tmpdir(), 'pw-l2-calib-e2e-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  // The customer's real providers: a grpc-go ledger, a TLS queue and a payments sandbox, under their own CA.
  const providerImage = execFileSync('docker', ['build', '-q', '-t', 'pw-l2-calib-real-providers', join(apps, 'real-providers')], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
  const sandboxes = { ledger: 'sandbox.ledger.example.com', queue: 'sandbox.queue.example.com', pay: 'sandbox.pay.example.com' };
  const tls = await createOwnedTlsMaterial({ directory: join(root, 'real-tls'), worldId: 'real-providers', hostnames: Object.values(sandboxes) });
  const token = `live_${randomUUID()}`, provider = `pw-l2-calib-providers-${randomUUID()}`;
  await backend.run(['create', '--name', provider, '--label', 'dev.worlds.e2e=pw-l2-calib', '--publish', '127.0.0.1::8444', '--publish', '127.0.0.1::8445', '--publish', '127.0.0.1::8446', '--env', `PROVIDER_TOKEN=${token}`, providerImage]);
  t.after(async () => { try { await backend.run(['rm', '-f', provider]); } catch {} });
  const staged = join(root, 'tls-stage');
  await mkdir(staged, { recursive: true });
  await cp(tls.certPath, join(staged, 'cert.pem')); await cp(tls.keyPath, join(staged, 'key.pem'));
  await backend.run(['cp', `${staged}/.`, `${provider}:/tls`]);
  await backend.run(['start', provider]);
  const providerLog = async () => (await backend.run(['logs', provider], { includeStderr: true })).split('\n').filter(line => line.startsWith('PROVIDER '));
  for (let attempt = 0; !/REAL-PROVIDERS-READY/.test(await backend.run(['logs', provider], { includeStderr: true })); attempt++) { assert.ok(attempt < 100, 'real providers ready'); await new Promise(resolve => setTimeout(resolve, 100)); }
  const port = async inner => Number((await backend.run(['port', provider, `${inner}/tcp`])).trim().split(':').pop());
  const ports = { ledger: await port(8444), queue: await port(8445), pay: await port(8446) };
  const asked = [];
  const lookup = (host, options, callback) => { asked.push(host); return options?.all ? callback(null, [{ address: '127.0.0.1', family: 4 }]) : callback(null, '127.0.0.1', 4); };
  const ca = await readFile(tls.caPath, 'utf8');
  // One host SecretStore holds the customer's credential and every host key: replay checkpoints, gateway admissions, receipts.
  const store = new SecretStore({ directory: join(root, 'secrets'), key: randomBytes(32) });
  t.after(() => store.close());
  const scope = { namespace: 'network-calibration', tenant: 'acme' };
  const reference = store.put({ name: 'provider-token', value: token, scope });
  const credential = { reference, scope, header: 'authorization', scheme: 'Bearer' };
  const checkpointDirectory = join(root, 'checkpoints');
  const LEDGER = '/ledger.v1.Ledger/Post';
  const ledgerReplay = (reply) => { const checkpoint = grpcCheckpoint({ key: store.admissionKey('grpc-replay-checkpoint'), authority: 'ledger.example.com', method: LEDGER, request: grpcFrame('amount=5'), response: grpcFrame(reply) }); persistGrpcReplayCheckpoint({ directory: checkpointDirectory, checkpoint, key: store.admissionKey('grpc-replay-checkpoint') }); return checkpoint; };
  const ledger = ledgerReplay('posted=1'), wrongLedger = ledgerReplay('posted=2');
  const queue = opaqueCheckpoint({ key: store.admissionKey('opaque-tls-replay-checkpoint'), authority: 'queue.example.com', request: Buffer.from('PUBLISH charges 5\n'), response: Buffer.from('ACK 1\n') });
  persistOpaqueTlsReplayCheckpoint({ directory: checkpointDirectory, checkpoint: queue, key: store.admissionKey('opaque-tls-replay-checkpoint') });
  const payments = compileProviderContract({ apiVersion: 'worlds.dev/v1alpha1', kind: 'ProviderContract', metadata: { name: 'payments' }, fidelity: 'contract-mock', entities: [], providers: [{ id: 'payments', operations: [{ id: 'charge', method: 'POST', path: '/v1/charges', response: { status: 201, body: { $literal: { id: 'ch_1', status: 'succeeded' } } } }] }], claims: [{ id: 'charge', requiresOperations: ['payments.charge'] }], seed: {} });
  const stateMachines = { [payments.digest]: payments };
  const { modelId, emulatorCatalog } = await ratesEmulator(join(root, 'catalog'));
  const base = { networkCalibration: { enabled: true, ceiling: { requests: 4, responseBytes: 65536 } }, calibrationDirectory: join(root, 'calibrations'), secretStore: store, emulatorCatalog, checkpointDirectory };
  const calibrate = (inner, request) => { const capabilities = { ...base, realTransport: { lookup, port: ports[inner], ca } }; return runNetworkCalibration({ capabilities, stateMachines, admitStandIn: standIn => admitNetworkStandIn({ ...standIn, capabilities }), request: { kind: 'WorldsNetworkCalibrationRequest', version: 1, maxAgeHours: 24, budget: { requests: 1, responseBytes: 4096, timeoutMs: 10_000 }, ...request } }); };
  const sandboxed = (inner, operation) => ({ mode: 'sandbox', authority: `${sandboxes[inner]}:443`, marker: null, operations: [operation] });
  const ledgerRequest = checkpoint => ({ subject: { protocol: 'grpc', authority: 'ledger.example.com:443', model: 'replay', reference: checkpoint.digest }, cases: [{ id: 'post', method: 'POST', path: LEDGER, compare: 'exact' }], credential, writes: sandboxed('ledger', `POST ${LEDGER}`) });
  const payRequest = { subject: { protocol: 'https', authority: 'api.pay.example.com:443', model: 'state-machine', reference: payments.digest }, cases: [{ id: 'charge', method: 'POST', path: '/v1/charges', compare: 'shape', body: { amount: 5 } }], credential, writes: sandboxed('pay', 'POST /v1/charges') };
  const receipts = {
    ledger: await calibrate('ledger', ledgerRequest(ledger)),
    queue: await calibrate('queue', { subject: { protocol: 'tls', authority: 'queue.example.com:443', model: 'replay', reference: queue.digest }, cases: [{ id: 'publish', method: 'STREAM', path: '*', compare: 'exact' }], credential: null, writes: sandboxed('queue', 'STREAM *') }),
    pay: await calibrate('pay', payRequest),
  };
  for (const [name, receipt] of Object.entries(receipts)) {
    assert.equal(receipt.status, 'calibrated', `${name}: ${JSON.stringify(receipt.cases)}`);
    assert.doesNotMatch(JSON.stringify(receipt), new RegExp(`${token}|${reference}`));
  }
  assert.deepEqual(receipts.ledger.cases.map(item => [item.real.status, item.sent, item.declared.mode]), [[0, ledger.requestDigest, 'sandbox']]);
  // Every probe reached only the declared sandboxes, once each.
  assert.deepEqual(asked, Object.values(sandboxes));
  // (The test reaches the providers on published ports, which the Host header names.)
  assert.deepEqual((await providerLog()).map(line => line.replace(/\.com:\d+ /u, '.com ')), ['PROVIDER grpc /ledger.v1.Ledger/Post "amount=5"', 'PROVIDER tls "PUBLISH charges 5\\n"', 'PROVIDER https POST sandbox.pay.example.com /v1/charges "{\\"amount\\":5}"']);
  // Negative controls: a replay that answers otherwise diverges, and an undeclared write is refused before anything is sent.
  const diverged = await calibrate('ledger', ledgerRequest(wrongLedger));
  assert.deepEqual([diverged.status, diverged.cases[0].reason], ['diverged', 'stand-in-differs']);
  const { writes: _writes, ...undeclared } = payRequest;
  await assert.rejects(calibrate('pay', undeclared), /write-undeclared/);
  assert.equal((await providerLog()).length, 4);
  const worldCapabilities = { checkpointDirectory, secretStore: store, emulatorCatalog, calibrationDirectory: base.calibrationDirectory };
  const keys = { secretStore: store };

  // A Go program's gRPC ledger cut, answered by the calibrated replay, reads calibrated; the mismatched replay would not.
  const goImage = execFileSync('docker', ['build', '-q', '-t', 'pw-l2-calib-netapp-go', join(apps, 'go')], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
  const go = await committed(root, 'go', 'main.go', ['ledger.proto']);
  const goCandidate = authority => go.inventory.candidates.find(item => item.coordinate.authority === authority);
  const goPlan = reference => plainPlan(go.inventory, [{ candidateId: goCandidate('api.rates.example.com:443').id, operations: ['/v1/rates'], capabilities: ['respond'], controlId: 'rates' }, { candidateId: goCandidate('ledger.example.com:443').id, operations: [LEDGER], capabilities: ['respond'], controlId: 'ledger' }],
    [{ id: 'rates', kind: 'emulator', reference: modelId }, { id: 'ledger', kind: 'replay', reference }]);
  const admitGo = reference => admitNetworkWorld({ source: go.source, networkWorld: { inventory: go.inventory, plan: goPlan(reference) }, repositoryIntake: { discoverNetworkBoundaryCandidates }, capabilities: worldCapabilities });
  assert.equal(admitGo(wrongLedger.digest).routes[1].calibration, null);
  const goAdmitted = admitGo(ledger.digest);
  assert.equal(goAdmitted.routes[1].calibration.digest, receipts.ledger.digest);
  const goRun = await runInWorld({ backend, admitted: goAdmitted, image: goImage, runtime: 'go', networkWorld: { inventory: go.inventory, plan: goPlan(ledger.digest) }, source: go.source, t, keys });
  assert.match(goRun.output, /LEDGER posted=1/, goRun.output);
  assert.deepEqual(goRun.outcomes.cuts.map(cut => [cut.protocol, cut.basis, cut.satisfied, cut.fidelity.label]).sort(), [['grpc', 'replay', true, 'calibrated'], ['https', 'emulator', true, 'simulated']]);

  // A Node program's queue (opaque TLS) and payment (a write) cuts read calibrated; its other cuts stay simulated.
  const nodeImage = execFileSync('docker', ['build', '-q', '-t', 'pw-l2-calib-netapp-node-replays', join(apps, 'node-replays')], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
  const node = await committed(root, 'node-replays', 'index.mjs');
  const nodeCandidate = authority => node.inventory.candidates.find(item => item.coordinate.authority === authority);
  const archived = await httpCheckpoint({ directory: checkpointDirectory, hostname: 'archive.example.net', origin: 'http://archive.example.net:8081', method: 'GET', path: '/v1/archive', requestBody: '', status: 200, responseBody: '{"archived":3}', boundaryId: 'archive' });
  const nodeWorld = { inventory: node.inventory, stateMachines, plan: plainPlan(node.inventory, [
    { candidateId: nodeCandidate('api.rates.example.com:443').id, operations: ['/v1/rates'], capabilities: ['respond'], controlId: 'rates' },
    { candidateId: nodeCandidate('api.pay.example.com:443').id, operations: ['/v1/charges'], capabilities: ['respond'], controlId: 'pay' },
    { candidateId: nodeCandidate('archive.example.net:8081').id, operations: ['/v1/archive'], capabilities: ['respond'], controlId: 'archive' },
    { candidateId: nodeCandidate('queue.example.com:443').id, operations: ['*'], capabilities: ['respond'], controlId: 'queue' },
  ], [{ id: 'rates', kind: 'emulator', reference: modelId }, { id: 'pay', kind: 'state-machine', reference: payments.digest }, { id: 'archive', kind: 'replay', reference: archived.digest }, { id: 'queue', kind: 'replay', reference: queue.digest }]) };
  const nodeAdmitted = admitNetworkWorld({ source: node.source, networkWorld: nodeWorld, repositoryIntake: { discoverNetworkBoundaryCandidates }, capabilities: worldCapabilities });
  const nodeRun = await runInWorld({ backend, admitted: nodeAdmitted, image: nodeImage, runtime: 'node', networkWorld: nodeWorld, t, keys });
  assert.match(nodeRun.output, /PAY 201 \{"id":"ch_1","status":"succeeded"\}/, nodeRun.output);
  assert.match(nodeRun.output, /QUEUE "ACK 1\\n"/, nodeRun.output);
  assert.deepEqual(nodeRun.outcomes.cuts.map(cut => [cut.authority, cut.satisfied, cut.fidelity.label]).sort(), [['api.pay.example.com:443', true, 'calibrated'], ['api.rates.example.com:443', true, 'simulated'], ['archive.example.net:8081', true, 'simulated'], ['queue.example.com:443', true, 'calibrated']]);
  assert.deepEqual(nodeRun.evidence.calibrations.map(item => item.digest).sort(), [receipts.pay.digest, receipts.queue.digest].sort());
  t.diagnostic(`calibrated: ${Object.entries(receipts).map(([name, receipt]) => `${name}=${receipt.digest.slice(7, 19)}`).join(', ')}; diverged ledger ${diverged.digest.slice(7, 19)}`);
});
