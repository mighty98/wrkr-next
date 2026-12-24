// End-to-end network worlds for services whose outside API endpoint comes
// from the environment or from configuration, on a real Docker engine: a Go
// service reading RATES_URL into a client constructor, a Python client class
// given os.environ["RATES_URL"], a Node service whose RATES_URL defaults to a
// public origin (and which also calls an inventory service by address), a
// Spring Boot application whose RestClient bean is built from the property
// rates.base-url, and an ASP.NET Core host whose typed HttpClient reads the
// options key Rates:BaseUrl. Discovery proves each key is an endpoint from the
// committed source; the world sets the key to the stand-in, reads it back from
// the created container, and the gateway answers the call. The receipt
// records the binding, and an unadmitted authority is still an escape.
//
// Opt-in: WORLDS_DOCKER_E2E=1 npm test. It builds the owned protocol
// runtime and one image per service (network needed for the build only);
// WORLDS_CONFIG_E2E_ONLY=spring,dotnet runs only the named services.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateWorldExecutionReceipt } from '@thewrkr/worlds-contracts/world-receipt';
import { validateNetworkWorldEvidence, networkCutOutcomes } from '@thewrkr/worlds-contracts/network-world';
import { discoverNetworkBoundaryCandidates, discoverNetworkBoundaryInventory } from '@thewrkr/worlds-intake/network/network-boundary-discovery';
import { DockerBackend } from '@thewrkr/worlds-worker/container/oci';
import { ensureOwnedProtocolRuntime } from '@thewrkr/worlds-worker/core/protocol-runtime';
import { admitNetworkWorld, openNetworkWorld, networkWorldEvidence } from '@thewrkr/worlds-worker/network/network-world';
import { ratesContract } from '../../worlds-boundary/test/fixtures/network-world.mjs';

const enabled = process.env.WORLDS_DOCKER_E2E === '1';
const only = process.env.WORLDS_CONFIG_E2E_ONLY ? new Set(process.env.WORLDS_CONFIG_E2E_ONLY.split(',')) : null;
const execute = promisify(execFile);
const apps = fileURLToPath(new URL('./fixtures/network-world-config-apps/', import.meta.url));
const SERVICES = [
  { app: 'go', runtime: 'go', entry: 'main.go', key: 'RATES_URL', value: 'https://rates-url.env.worlds.invalid', authority: 'rates-url.env.worlds.invalid:443' },
  { app: 'python', runtime: 'python', entry: 'app.py', key: 'RATES_URL', value: 'https://rates-url.env.worlds.invalid', authority: 'rates-url.env.worlds.invalid:443' },
  { app: 'node', runtime: 'node', entry: 'index.mjs', key: 'RATES_URL', value: 'https://api.rates.example.com', authority: 'api.rates.example.com:443', address: '10.20.30.40:8080' },
  { app: 'spring', runtime: 'jvm', entry: 'src/main/java/com/example/rates/RatesApplication.java', key: 'RATES_BASEURL', value: 'http://rates-baseurl.env.worlds.invalid', authority: 'rates-baseurl.env.worlds.invalid:80' },
  { app: 'dotnet', runtime: 'dotnet', entry: 'Program.cs', key: 'Rates__BaseUrl', value: 'http://rates-baseurl.env.worlds.invalid', authority: 'rates-baseurl.env.worlds.invalid:80' },
];

test('a configuration-bound endpoint is cut by setting its key to the stand-in, for every service stack', { skip: !enabled && 'set WORLDS_DOCKER_E2E=1 to run against Docker', timeout: 4 * 3_600_000 }, async t => {
  const backend = new DockerBackend({ timeoutMs: 1_800_000 });
  const simulatorRuntime = await ensureOwnedProtocolRuntime({ backend });
  const root = await mkdtemp(join(tmpdir(), 'pw-config-world-e2e-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const service of SERVICES.filter(item => !only || only.has(item.app))) await t.test(service.app, { timeout: 3_600_000 }, async () => {
    // Built asynchronously, so a slow dependency download never blocks the test's own timers.
    const image = (await execute('docker', ['build', '-q', '-t', `pw-cfgapp-${service.app}`, join(apps, service.app)], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })).stdout.trim();
    const repository = join(root, service.app);
    await cp(join(apps, service.app), repository, { recursive: true });
    const git = (...args) => execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8' }).trim();
    git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'service');
    const source = { repository, revision: git('rev-parse', 'HEAD') };
    const inventory = discoverNetworkBoundaryInventory({ ...source, entry: { path: service.entry, symbol: null } });
    // The committed source proves the key is the rates endpoint; nothing names its real host.
    const rates = inventory.candidates.find(item => item.coordinate.authority === service.authority);
    assert.deepEqual(rates?.bindings, [{ source: 'env', key: service.key, value: service.value }], `${service.app} inventory: ${JSON.stringify(inventory.candidates.map(item => [item.coordinate.authority, item.bindings]))}`);
    assert.ok(inventory.candidates.some(item => item.coordinate.authority === 'telemetry.vendor.example.io:443'), `${service.app} also names telemetry, which the plan leaves uncut`);
    const contract = ratesContract({ name: `config-rates-${service.app}` });
    const cuts = [{ candidateId: rates.id, operations: [...rates.operations], capabilities: ['respond'], controlId: 'rates' }];
    const networkModels = [{ id: 'rates', kind: 'state-machine', reference: contract.digest }];
    const stateMachines = { [contract.digest]: contract };
    let address;
    if (service.address) {
      address = inventory.candidates.find(item => item.coordinate.authority === service.address);
      assert.equal(address?.coordinate.protocol, 'http');
      const stock = ratesContract({ name: `config-stock-${service.app}`, body: { base: 'EUR', quote: 'GBP', rate: 0.8 } });
      stateMachines[stock.digest] = stock;
      cuts.push({ candidateId: address.id, operations: ['/v1/rates'], capabilities: ['respond'], controlId: 'stock' });
      networkModels.push({ id: 'stock', kind: 'state-machine', reference: stock.digest });
    }
    const plan = { kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: { arguments: [], argv: [], env: {}, stdin: null, files: [] }, cuts, controls: null, networkModels, clock: null, randomSeed: null };
    const admitted = admitNetworkWorld({ source, networkWorld: { inventory, plan, stateMachines }, repositoryIntake: { discoverNetworkBoundaryCandidates }, capabilities: {} });
    const id = randomUUID(), network = `pw-cfg-${id}`, owner = { label: 'dev.worlds.e2e', value: id }, app = `pw-cfg-app-${id}`;
    await backend.run(['network', 'create', '--internal', '--label', `${owner.label}=${owner.value}`, network]);
    let world;
    try {
      const imageEnv = JSON.parse(await backend.run(['image', 'inspect', '--format', '{{json .Config.Env}}', image])) ?? [];
      world = await openNetworkWorld({ backend, admitted, network, owner, name: `pw-cfg-gw-${id}`, runtime: simulatorRuntime, applicationImage: image, applicationRuntime: service.runtime, imageEnv, keys: {} });
      assert.ok(world.createArguments.includes(`${service.key}=${service.value}`), 'the world sets the bound key');
      await backend.run(['create', '--name', app, '--network', world.networkMode, '--label', `${owner.label}=${owner.value}`, ...world.createArguments, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '768m', image]);
      await world.prepare(app);
      await backend.run(['start', '--attach', app], { timeout: 300_000 });
      const output = await backend.run(['logs', app], { includeStderr: true });
      assert.match(output, /RATES 200 \{"base":"EUR","quote":"USD","rate":1\.1\}/, `${service.app} output:\n${output}`);
      assert.match(output, /ESCAPE-REFUSED/, `${service.app} output:\n${output}`);
      // Only the transparent proxy hands an address-routed connection to the gateway; the tun router refuses it as an escape.
      const routed = world.trust.route !== 'unavailable' && world.trust.routeMechanism === 'tproxy';
      if (address) assert.match(output, routed ? /ADDRESS 200 \{"base":"EUR","quote":"GBP","rate":0\.8\}/ : /ADDRESS-ERROR/, `${service.app} output:\n${output}`);
      const evidence = networkWorldEvidence({ admitted, events: await world.collect(), trust: world.trust });
      assert.equal(validateWorldExecutionReceipt(evidence.receipt, admitted.admission).digest, evidence.receipt.digest);
      const outcomes = networkCutOutcomes(validateNetworkWorldEvidence(evidence, { plan, inventory }), Date.now());
      const ratesCut = outcomes.cuts.find(cut => cut.candidateId === rates.id);
      assert.deepEqual({ satisfied: ratesCut.satisfied, label: ratesCut.fidelity.label, bindings: ratesCut.bindings }, { satisfied: true, label: 'simulated', bindings: [{ key: service.key, value: service.value }] }, JSON.stringify(ratesCut));
      assert.deepEqual(evidence.routes.find(route => route.cutId === rates.id).bindings, rates.bindings);
      if (address) assert.equal(outcomes.cuts.find(cut => cut.candidateId === address.id).satisfied, routed);
      assert.ok(outcomes.gaps.some(gap => gap.coordinate.authority === 'telemetry.vendor.example.io:443'), `${service.app} escape recorded: ${JSON.stringify(outcomes.gaps)}`);
      assert.ok(outcomes.followUps.some(item => item.authority === 'telemetry.vendor.example.io:443'), 'the escape becomes a follow-up to review');
      t.diagnostic(`${service.app}: ${service.key}=${service.value} calls=${ratesCut.calls}${address ? `; address ${service.address} ${routed ? 'answered through the world route' : 'unrouted (no transparent proxy)'}` : ''}; escapes=${outcomes.gaps.map(gap => gap.coordinate.authority).join(',')}; trust=${world.trust.mechanisms.join('+')}`);
    } finally {
      try { await backend.run(['rm', '-f', app]); } catch {}
      try { await world?.close(); } finally { await backend.run(['network', 'rm', network]); }
    }
  });
});
