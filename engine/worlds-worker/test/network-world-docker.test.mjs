// End-to-end network worlds on a real Docker engine. Each language's service
// calls an external HTTPS API (and, for Go, a gRPC ledger) by its public name.
// The world answers through its gateway with real models, injects CA trust the
// language's own TLS stack honours, refuses an unadmitted authority, and turns
// the gateway log into a world execution receipt.
//
// Opt-in: WORLDS_DOCKER_E2E=1 npm test. It builds the owned protocol
// runtime and one small image per language (network needed for the build only).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateWorldExecutionReceipt } from '@thewrkr/worlds-contracts/world-receipt';
import { cutFidelity } from '@thewrkr/worlds-contracts/world-fidelity';
import { validateNetworkWorldEvidence, networkCutOutcomes } from '@thewrkr/worlds-contracts/network-world';
import { persistGrpcReplayCheckpoint } from '@thewrkr/worlds-boundary/grpc/grpc-replay-checkpoint-store';
import { discoverNetworkBoundaryCandidates, discoverNetworkBoundaryInventory } from '@thewrkr/worlds-intake/network/network-boundary-discovery';
import { DockerBackend } from '@thewrkr/worlds-worker/container/oci';
import { ensureOwnedProtocolRuntime } from '@thewrkr/worlds-worker/core/protocol-runtime';
import { admitNetworkWorld, openNetworkWorld, networkWorldReceipt } from '@thewrkr/worlds-worker/network/network-world';
import { ratesContract, grpcFrame, grpcCheckpoint } from '../../worlds-boundary/test/fixtures/network-world.mjs';

const enabled = process.env.WORLDS_DOCKER_E2E === '1';
const apps = fileURLToPath(new URL('./fixtures/network-world-apps/', import.meta.url));
const KEYS = { 'grpc-replay-checkpoint': randomBytes(32), 'opaque-tls-replay-checkpoint': randomBytes(32), 'domain-simulator-gateway': randomBytes(32) };
const secretStore = { admissionKey: purpose => Buffer.from(KEYS[purpose]) };
const LEDGER_METHOD = '/ledger.v1.Ledger/Post';
const LANGUAGES = [
  { language: 'go', runtime: 'go', grpc: true },
  { language: 'python', runtime: 'python' },
  { language: 'java', runtime: 'jvm' },
  { language: 'rust', runtime: 'rust' },
  { language: 'node', runtime: 'node' },
];

test('network worlds answer outbound HTTPS and gRPC for every language through the gateway', { skip: !enabled && 'set WORLDS_DOCKER_E2E=1 to run against Docker', timeout: 1_800_000 }, async t => {
  const backend = new DockerBackend({ timeoutMs: 900_000 });
  const simulatorRuntime = await ensureOwnedProtocolRuntime({ backend });
  const root = await mkdtemp(join(tmpdir(), 'pw-network-e2e-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const { language, runtime, grpc } of LANGUAGES) await t.test(language, async () => {
    const image = execFileSync('docker', ['build', '-q', '-t', `pw-netapp-${language}`, join(apps, language)], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
    // The service's committed source is the only authority for its boundaries.
    const repository = join(root, language);
    await cp(join(apps, language), repository, { recursive: true });
    if (grpc) await cp(join(apps, 'ledger.proto'), join(repository, 'ledger.proto'));
    const git = (...args) => execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8' }).trim();
    git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'service');
    const source = { repository, revision: git('rev-parse', 'HEAD') };
    const inventory = discoverNetworkBoundaryInventory({ ...source, entry: { path: language === 'java' ? 'App.java' : (execFileSync('git', ['-C', repository, 'ls-files'], { encoding: 'utf8' }).split('\n').find(file => /\.(?:go|py|rs|mjs)$/.test(file))), symbol: null } });
    const candidate = authority => inventory.candidates.find(item => item.coordinate.authority === authority);
    assert.ok(candidate('api.rates.example.com:443'), `${language} source proves the rates authority`);
    assert.ok(candidate('telemetry.vendor.example.io:443'), `${language} source also names the telemetry authority, which the plan leaves uncut`);
    const contract = ratesContract({ name: `rates-${language}` });
    const checkpointDirectory = join(root, `${language}-checkpoints`);
    const cuts = [{ candidateId: candidate('api.rates.example.com:443').id, operations: ['/v1/rates'], capabilities: ['respond'], controlId: 'rates' }];
    const networkModels = [{ id: 'rates', kind: 'state-machine', reference: contract.digest }];
    if (grpc) {
      const checkpoint = grpcCheckpoint({ key: KEYS['grpc-replay-checkpoint'], authority: 'ledger.example.com', method: LEDGER_METHOD, request: grpcFrame('amount=5'), response: grpcFrame('posted=1') });
      persistGrpcReplayCheckpoint({ directory: checkpointDirectory, checkpoint, key: Buffer.from(KEYS['grpc-replay-checkpoint']) });
      cuts.push({ candidateId: candidate('ledger.example.com:443').id, operations: [LEDGER_METHOD], capabilities: ['respond'], controlId: 'ledger' });
      networkModels.push({ id: 'ledger', kind: 'replay', reference: checkpoint.digest });
    }
    const plan = { kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: { arguments: [], argv: [], env: {}, stdin: null, files: [] }, cuts, controls: null, networkModels, clock: null, randomSeed: null };
    const admitted = admitNetworkWorld({ source, networkWorld: { inventory, plan, stateMachines: { [contract.digest]: contract } }, repositoryIntake: { discoverNetworkBoundaryCandidates }, capabilities: { checkpointDirectory, secretStore } });
    const id = randomUUID(), network = `pw-e2e-${id}`, owner = { label: 'dev.worlds.e2e', value: id }, app = `pw-e2e-app-${id}`;
    await backend.run(['network', 'create', '--internal', '--label', `${owner.label}=${owner.value}`, network]);
    let world;
    try {
      const imageEnv = JSON.parse(await backend.run(['image', 'inspect', '--format', '{{json .Config.Env}}', image])) ?? [];
      world = await openNetworkWorld({ backend, admitted, network, owner, name: `pw-e2e-gw-${id}`, runtime: simulatorRuntime, applicationImage: image, applicationRuntime: runtime, imageEnv, keys: { secretStore } });
      await backend.run(['create', '--name', app, '--network', world.networkMode, '--label', `${owner.label}=${owner.value}`, ...world.createArguments, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '512m', image]);
      await backend.run(['start', '--attach', app], { timeout: 120_000 });
      const output = await backend.run(['logs', app], { includeStderr: true });
      assert.match(output, /RATES 200 \{"base":"EUR","quote":"USD","rate":1\.1\}/, `${language} output:\n${output}`);
      if (grpc) assert.match(output, /LEDGER posted=1/, `${language} output:\n${output}`);
      assert.match(output, /ESCAPE-REFUSED/, `${language} output:\n${output}`);
      const events = await world.collect();
      const receipt = networkWorldReceipt({ admitted, events });
      assert.equal(validateWorldExecutionReceipt(receipt, admitted.admission).digest, receipt.digest);
      for (const cut of receipt.cuts) {
        assert.equal(cut.installed, true); assert.ok(cut.calls >= 1, `${language} reached ${cut.candidateId}`);
        assert.deepEqual(cut.unused, []); assert.deepEqual(cut.unexpected, []);
        assert.deepEqual(cutFidelity(cut, Date.now()), { boundary: 'simulated', label: 'simulated' });
      }
      assert.ok(receipt.escapes.some(escape => escape.coordinate.authority === 'telemetry.vendor.example.io:443' && escape.disposition === 'denied'), `${language} escape recorded: ${JSON.stringify(receipt.escapes)}`);
      assert.equal(world.trust.runtime, runtime);
      if (language === 'go') assert.deepEqual(world.trust.findings.map(finding => finding.code), ['system-trust-store-absent']);
      else assert.ok(world.trust.mechanisms.includes('system-store'), `${language} system store replaced`);
      t.diagnostic(`${language}: ${receipt.cuts.map(cut => `${cut.candidateId} calls=${cut.calls} basis=${cut.basis}`).join('; ')}; escapes=${receipt.escapes.map(escape => `${escape.coordinate.protocol}:${escape.coordinate.authority}`).join(',')}; trust=${world.trust.mechanisms.join('+')}`);
    } finally {
      try { await backend.run(['rm', '-f', app]); } catch {}
      try { await world?.close(); } finally { await backend.run(['network', 'rm', network]); }
    }
  });
});

// The same world through the real assurance adapters: the repository is
// materialized from its own Dockerfile, the network world is admitted against
// its committed source, and the receipt arrives in the adapter's evidence.
async function adapterFixture(root, application) {
  const repository = join(root, application);
  await cp(join(apps, application), repository, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'service');
  const revision = git('rev-parse', 'HEAD'), entry = application === 'node' ? 'index.mjs' : 'server.mjs';
  const inventory = discoverNetworkBoundaryInventory({ repository, revision, entry: { path: entry, symbol: null } });
  const contract = ratesContract({ name: `adapter-${application}` });
  const rates = inventory.candidates.find(item => item.coordinate.authority === 'api.rates.example.com:443');
  const plan = { kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: { arguments: [], argv: [], env: {}, stdin: null, files: [] }, cuts: [{ candidateId: rates.id, operations: ['/v1/rates'], capabilities: ['respond'], controlId: 'rates' }], controls: null, networkModels: [{ id: 'rates', kind: 'state-machine', reference: contract.digest }], clock: null, randomSeed: null };
  return { source: { repository, revision, cacheDirectory: join(root, `${application}-cache`), repositoryId: application }, networkWorld: { inventory, plan, stateMachines: { [contract.digest]: contract } }, rates };
}

test('repository-runtime and http-service sessions attach the network world', { skip: !enabled && 'set WORLDS_DOCKER_E2E=1 to run against Docker', timeout: 1_800_000 }, async t => {
  const { createRepositoryRuntimeAssuranceAdapter, createRepositoryServiceAssuranceAdapter } = await import('@thewrkr/worlds-intake/repository/repository-assurance-adapter');
  const backend = new DockerBackend({ timeoutMs: 900_000 });
  const root = await mkdtemp(join(tmpdir(), 'pw-network-adapters-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await t.test('repository-runtime command', async () => {
    const { source, networkWorld, rates } = await adapterFixture(root, 'node');
    const result = await createRepositoryRuntimeAssuranceAdapter({ backend, allowBuildNetwork: true, networkWorld: {} }).execute({ source, node: { code: 'none' }, input: { argv: ['node', '/app/index.mjs'], networkWorld } });
    assert.equal(result.output.exitCode, 0); assert.match(result.output.logs, /RATES 200/); assert.match(result.output.logs, /ESCAPE-REFUSED/);
    assert.equal(result.evidence.network, 'owned-network-world');
    const receipt = result.evidence.networkWorld.receipt;
    const outcomes = networkCutOutcomes(validateNetworkWorldEvidence(result.evidence.networkWorld, networkWorld), Date.now());
    assert.deepEqual(outcomes.cuts.map(cut => [cut.candidateId, cut.satisfied, cut.fidelity.label]), [[rates.id, true, 'simulated']]);
    assert.deepEqual(outcomes.gaps.map(gap => gap.coordinate.authority), ['telemetry.vendor.example.io:443']);
    assert.deepEqual(receipt.cuts.map(cut => [cut.candidateId, cut.installed, cut.calls, cut.unexpected.length]), [[rates.id, true, 1, 0]]);
    assert.deepEqual(receipt.escapes.map(escape => escape.coordinate.authority), ['telemetry.vendor.example.io:443']);
  });
  await t.test('http-service request', async () => {
    const { source, networkWorld, rates } = await adapterFixture(root, 'node-service');
    const result = await createRepositoryServiceAssuranceAdapter({ backend, allowBuildNetwork: true, networkWorld: {} }).execute({ source, input: { revision: source.revision, sourcePath: 'server.mjs', method: 'GET', path: '/quote', headers: {}, body: null, networkWorld } });
    assert.deepEqual(result.output, { status: 200, body: { quote: 110, currency: 'USD' } });
    assert.deepEqual(result.evidence.networkWorld.receipt.cuts.map(cut => [cut.candidateId, cut.installed, cut.calls]), [[rates.id, true, 1]]);
    assert.equal(result.evidence.session.networkWorld.receiptDigest, result.evidence.networkWorld.receipt.digest);
    assert.equal(result.evidence.cleanup.status, 'closed');
  });
});
