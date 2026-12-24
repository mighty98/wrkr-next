import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { request as httpsRequest } from 'node:https';
import { connect as http2Connect } from 'node:http2';
import { createSocket } from 'node:dgram';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { sealBoundaryInventory, validateBoundaryInventory } from '@thewrkr/worlds-contracts/boundary-inventory';
import { validateWorldExecutionReceipt } from '@thewrkr/worlds-contracts/world-receipt';
import { cutFidelity } from '@thewrkr/worlds-contracts/world-fidelity';
import { createOwnedTlsMaterial } from '@thewrkr/worlds-boundary/core/owned-tls';
import { persistGrpcReplayCheckpoint } from '@thewrkr/worlds-boundary/grpc/grpc-replay-checkpoint-store';
import { startNetworkWorldGateway } from '@thewrkr/worlds-boundary/core/network-world-gateway';
import { discoverNetworkBoundaryCandidates, discoverNetworkBoundaryInventory } from '@thewrkr/worlds-intake/network/network-boundary-discovery';
import { admitNetworkWorld, networkWorldDiscovery, observeBindings, prepareNetworkWorldGateway, networkWorldReceipt, networkWorldEvidence, networkTrustInjection, networkTrustAfterRun, parseGatewayLog } from '@thewrkr/worlds-worker/network/network-world';
import { validateNetworkWorldEvidence, networkCutOutcomes } from '@thewrkr/worlds-contracts/network-world';
import { ratesContract, grpcFrame, grpcCheckpoint, httpCheckpoint } from '../../worlds-boundary/test/fixtures/network-world.mjs';
const WIN_SKIP = process.platform === 'win32' ? 'needs POSIX symlinks, file modes or process groups (Linux or macOS); skipped on Windows' : false;

const RATES = 'api.rates.example.com', LEDGER = 'ledger.example.com', METHOD = '/ledger.v1.Ledger/Post';
const LEDGER_REQUEST = grpcFrame('amount=5'), LEDGER_RESPONSE = grpcFrame('posted=1');
const KEYS = { 'grpc-replay-checkpoint': randomBytes(32), 'opaque-tls-replay-checkpoint': randomBytes(32), 'domain-simulator-gateway': randomBytes(32) };
// Like SecretStore.admissionKey: every call returns a fresh copy the caller may zero.
const secretStore = { admissionKey: purpose => Buffer.from(KEYS[purpose]) };
const repositoryIntake = { discoverNetworkBoundaryCandidates };
const root = await mkdtemp(join(tmpdir(), 'pw-network-world-'));
test.after(() => rm(root, { recursive: true, force: true }));

const FILES = {
  'cmd/rates/main.go': 'package main\n\nimport "net/http"\n\nfunc main() {\n\thttp.Get("https://api.rates.example.com/v1/rates")\n\tgrpc.NewClient("ledger.example.com:443")\n}\n',
  'proto/ledger.proto': 'syntax = "proto3";\npackage ledger.v1;\nservice Ledger {\n  rpc Post (PostRequest) returns (PostReply);\n}\n',
};
async function repository(files = FILES) {
  const directory = await mkdtemp(join(root, 'repo-'));
  for (const [path, content] of Object.entries(files)) { await mkdir(dirname(join(directory, path)), { recursive: true }); await writeFile(join(directory, path), content); }
  const git = (...args) => execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'fixture');
  return { repository: directory, revision: git('rev-parse', 'HEAD') };
}
const contract = ratesContract();
async function fixture() {
  const source = await repository();
  const inventory = discoverNetworkBoundaryInventory({ ...source, entry: { path: 'cmd/rates/main.go', symbol: null } });
  const byAuthority = authority => inventory.candidates.find(candidate => candidate.coordinate.authority === authority);
  const checkpointDirectory = join(root, `checkpoints-${randomBytes(4).toString('hex')}`);
  const checkpoint = grpcCheckpoint({ key: KEYS['grpc-replay-checkpoint'], authority: LEDGER, method: METHOD, request: LEDGER_REQUEST, response: LEDGER_RESPONSE });
  persistGrpcReplayCheckpoint({ directory: checkpointDirectory, checkpoint, key: Buffer.from(KEYS['grpc-replay-checkpoint']) });
  const plan = {
    kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest,
    inputs: { arguments: [], argv: [], env: {}, stdin: null, files: [] },
    cuts: [
      { candidateId: byAuthority(`${RATES}:443`).id, operations: ['/v1/rates'], capabilities: ['respond'], controlId: 'rates' },
      { candidateId: byAuthority(`${LEDGER}:443`).id, operations: [METHOD], capabilities: ['respond'], controlId: 'ledger' },
    ],
    controls: null,
    networkModels: [{ id: 'rates', kind: 'state-machine', reference: contract.digest }, { id: 'ledger', kind: 'replay', reference: checkpoint.digest }],
    clock: null, randomSeed: null,
  };
  return { source, inventory, plan, checkpointDirectory, byAuthority };
}

test('an admitted network world serves its cuts from real models and its gateway log becomes the receipt', { skip: WIN_SKIP }, async t => {
  const { source, inventory, plan, checkpointDirectory, byAuthority } = await fixture();
  const admitted = admitNetworkWorld({ source, networkWorld: { inventory, plan, stateMachines: { [contract.digest]: contract } }, repositoryIntake, capabilities: { checkpointDirectory, secretStore } });
  assert.deepEqual(admitted.routes.map(route => [route.hostname, route.protocol, route.model.kind, route.basis]), [[RATES, 'https', 'state-machine', 'synthetic'], [LEDGER, 'grpc', 'replay', 'replay']].sort((a, b) => byAuthority(`${a[0]}:443`).id < byAuthority(`${b[0]}:443`).id ? -1 : 1));
  const material = await createOwnedTlsMaterial({ directory: root, worldId: 'admitted', hostnames: [RATES, LEDGER] });
  const tls = { certificatePem: await readFile(material.certPath, 'utf8'), privateKeyPem: await readFile(material.keyPath, 'utf8') }, ca = await readFile(material.caPath, 'utf8');
  const prepared = prepareNetworkWorldGateway({ admitted, tls, network: 'pw-test', worldId: 'world-test', keys: { secretStore } });
  const lines = [];
  const gateway = await startNetworkWorldGateway({ config: prepared.config, keys: prepared.keys, host: '127.0.0.1', dnsPort: 0, address: '10.1.2.3', stateDirectory: join(root, 'state'), log: value => lines.push(JSON.stringify(value)), bind: () => 0 });
  t.after(() => gateway.close());
  const get = (servername, path) => new Promise((resolve, reject) => httpsRequest({ host: '127.0.0.1', port: gateway.ports[443], servername, ca, path, headers: { host: servername } }, response => { const chunks = []; response.on('data', chunk => chunks.push(chunk)); response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() })); }).on('error', reject).end());
  assert.deepEqual(JSON.parse((await get(RATES, '/v1/rates')).body), { base: 'EUR', quote: 'USD', rate: 1.1 });
  assert.equal((await get(RATES, '/v1/rates?base=GBP')).status, 200);
  const ledger = await new Promise((resolve, reject) => {
    const client = http2Connect(`https://127.0.0.1:${gateway.ports[443]}`, { ca, servername: LEDGER }); client.on('error', reject);
    const stream = client.request({ ':method': 'POST', ':path': METHOD, ':authority': LEDGER, 'content-type': 'application/grpc' });
    const chunks = []; stream.on('data', chunk => chunks.push(chunk)); stream.on('end', () => { client.close(); resolve(Buffer.concat(chunks)); }); stream.on('error', reject); stream.end(LEDGER_REQUEST);
  });
  assert.deepEqual(ledger, LEDGER_RESPONSE);
  await assert.rejects(get('telemetry.vendor.example.io', '/collect'));
  await new Promise((resolve, reject) => { const socket = createSocket('udp4'); socket.on('message', () => { socket.close(); resolve(); }); socket.on('error', reject); socket.send(Buffer.from([0, 7, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 7, ...Buffer.from('metrics'), 7, ...Buffer.from('example'), 3, ...Buffer.from('net'), 0, 0, 1, 0, 1]), gateway.dnsPort, '127.0.0.1'); });
  await new Promise(resolve => setTimeout(resolve, 50));

  const receipt = networkWorldReceipt({ admitted, events: parseGatewayLog(lines.join('\n')) });
  const evidence = networkWorldEvidence({ admitted, events: parseGatewayLog(lines.join('\n')), trust: networkTrustInjection({ runtime: 'go', stores: [], volume: 'pw-trust' }).profile });
  const outcomes = networkCutOutcomes(validateNetworkWorldEvidence(evidence, { plan, inventory }), Date.now());
  assert.deepEqual(outcomes.cuts.map(cut => cut.satisfied), [true, true]);
  assert.deepEqual(outcomes.gaps.map(gap => gap.coordinate.authority).sort(), ['metrics.example.net:53', 'telemetry.vendor.example.io:443']);
  assert.equal(validateWorldExecutionReceipt(receipt, admitted.admission).digest, receipt.digest);
  const cut = authority => receipt.cuts.find(item => item.candidateId === byAuthority(authority).id);
  assert.deepEqual({ ...cut(`${RATES}:443`), evidenceDigest: null }, { candidateId: byAuthority(`${RATES}:443`).id, mechanism: 'dns-gateway', basis: 'synthetic', calibration: null, installed: true, calls: 2, unused: [], unexpected: [], evidenceDigest: null });
  assert.equal(cut(`${LEDGER}:443`).calls, 1); assert.equal(cut(`${LEDGER}:443`).basis, 'replay');
  // Fidelity is read from the receipt: neither a state machine nor an uncalibrated replay is more than simulated.
  for (const item of receipt.cuts) assert.deepEqual(cutFidelity(item, Date.now()), { boundary: 'simulated', label: 'simulated' });
  assert.deepEqual(receipt.escapes.map(escape => [escape.coordinate.protocol, escape.coordinate.authority, escape.disposition, escape.attempts]), [['dns', 'metrics.example.net:53', 'denied', 1], ['tls', 'telemetry.vendor.example.io:443', 'denied', 1]]);
});

test('a plain-HTTP cut is replayed from a recording through the same host-sealed domain gateway', { skip: WIN_SKIP }, async t => {
  const ARCHIVE = 'archive.example.net';
  const source = await repository({ 'cmd/archive/main.go': 'package main\n\nimport "net/http"\n\nfunc main() {\n\thttp.Get("http://archive.example.net:8081/v1/archive")\n}\n' });
  const inventory = discoverNetworkBoundaryInventory({ ...source, entry: { path: 'cmd/archive/main.go', symbol: null } });
  const candidate = inventory.candidates.find(item => item.coordinate.authority === `${ARCHIVE}:8081`);
  assert.equal(candidate.coordinate.protocol, 'http');
  const checkpointDirectory = join(root, `plain-${randomBytes(4).toString('hex')}`);
  const checkpoint = await httpCheckpoint({ directory: checkpointDirectory, hostname: ARCHIVE, origin: `http://${ARCHIVE}:8081`, method: 'GET', path: '/v1/archive', requestBody: '', status: 200, responseBody: '{"archived":3}', boundaryId: 'archive' });
  const elsewhere = await httpCheckpoint({ directory: checkpointDirectory, hostname: ARCHIVE, origin: `https://${ARCHIVE}`, method: 'GET', path: '/v1/archive', requestBody: '', status: 200, responseBody: '{"archived":4}', boundaryId: 'archive' });
  const plan = { kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: { arguments: [], argv: [], env: {}, stdin: null, files: [] }, cuts: [{ candidateId: candidate.id, operations: ['/v1/archive'], capabilities: ['respond'], controlId: 'archive' }], controls: null, networkModels: [{ id: 'archive', kind: 'replay', reference: checkpoint.digest }], clock: null, randomSeed: null };
  const capabilities = { checkpointDirectory, secretStore };
  const discovery = networkWorldDiscovery({ inventory, capabilities });
  // Only the recording of this cut's own plain-HTTP origin is offered.
  assert.deepEqual(discovery.standIns[0].replays, [{ reference: checkpoint.digest, transport: 'http', operation: 'GET /v1/archive' }]);
  assert.throws(() => admitNetworkWorld({ source, networkWorld: { inventory, plan: { ...plan, networkModels: [{ id: 'archive', kind: 'replay', reference: elsewhere.digest }] } }, repositoryIntake, capabilities }), /recorded for another origin/);
  const admitted = admitNetworkWorld({ source, networkWorld: { inventory, plan }, repositoryIntake, capabilities });
  assert.deepEqual(admitted.routes.map(route => [route.protocol, route.model.kind, route.model.transport, route.basis]), [['http', 'replay', 'http', 'replay']]);
  const material = await createOwnedTlsMaterial({ directory: root, worldId: 'plain', hostnames: [ARCHIVE] });
  const tls = { certificatePem: await readFile(material.certPath, 'utf8'), privateKeyPem: await readFile(material.keyPath, 'utf8') };
  const prepared = prepareNetworkWorldGateway({ admitted, tls, network: 'pw-test', worldId: 'world-plain', keys: { secretStore } });
  // The gateway admission is sealed with the domain-gateway host key, without a TLS identity.
  assert.deepEqual(Object.keys(prepared.keys), ['domain']);
  assert.equal(prepared.config.routes[0].model.admission.tlsIdentity, null);
  assert.equal(prepared.config.routes[0].model.sourceBinding.transport, 'dns-http-simulator-v1');
  const gatewayDirectory = join(root, `plain-gateway-${randomBytes(4).toString('hex')}`);
  for (const [file, content] of Object.entries(prepared.files)) { await mkdir(dirname(join(gatewayDirectory, file)), { recursive: true }); await writeFile(join(gatewayDirectory, file), content); }
  prepared.config.routes[0].model.checkpointDirectory = join(gatewayDirectory, 'checkpoints');
  const lines = [];
  const gateway = await startNetworkWorldGateway({ config: prepared.config, keys: prepared.keys, host: '127.0.0.1', dnsPort: 0, address: '10.1.2.4', stateDirectory: join(root, 'plain-state'), log: value => lines.push(JSON.stringify(value)), bind: () => 0 });
  t.after(() => gateway.close());
  const { request: httpRequest } = await import('node:http');
  const answer = await new Promise((resolve, reject) => httpRequest({ host: '127.0.0.1', port: gateway.ports[8081], path: '/v1/archive', headers: { host: `${ARCHIVE}:8081` } }, response => { const chunks = []; response.on('data', chunk => chunks.push(chunk)); response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() })); }).on('error', reject).end());
  assert.deepEqual(answer, { status: 200, body: '{"archived":3}' });
  const receipt = networkWorldReceipt({ admitted, events: parseGatewayLog(lines.join('\n')) });
  assert.deepEqual(receipt.cuts.map(cut => [cut.basis, cut.installed, cut.calls, cut.unused.length, cut.unexpected.length]), [['replay', true, 1, 0, 0]]);
  // A gateway given another host key refuses the sealed admission before it serves anything.
  await assert.rejects(startNetworkWorldGateway({ config: prepared.config, keys: { domain: randomBytes(32) }, host: '127.0.0.1', dnsPort: 0, address: '10.1.2.4', stateDirectory: join(root, 'plain-state-2'), log: () => {}, bind: () => 0 }), /not authenticated by this host key/);
});

test('a cut the model never answered is unused, and a refused request is unexpected', async () => {
  const { source, inventory, plan, checkpointDirectory, byAuthority } = await fixture();
  const admitted = admitNetworkWorld({ source, networkWorld: { inventory, plan, stateMachines: { [contract.digest]: contract } }, repositoryIntake, capabilities: { checkpointDirectory, secretStore } });
  const rates = byAuthority(`${RATES}:443`).id, ledger = byAuthority(`${LEDGER}:443`).id;
  const events = [{ pwnet: 1, event: 'ready', routes: [{ cutId: rates }] }, { pwnet: 1, event: 'exchange', cutId: rates, operation: '/v1/admin', matched: false, reason: 'operation-not-admitted' }];
  const receipt = networkWorldReceipt({ admitted, events });
  const byId = new Map(receipt.cuts.map(item => [item.candidateId, item]));
  assert.deepEqual(byId.get(rates).unused, [{ operation: '/v1/rates', remaining: 1 }]);
  assert.deepEqual(byId.get(rates).unexpected, [{ operation: '/v1/admin', reason: 'operation-not-admitted', count: 1 }]);
  assert.deepEqual({ installed: byId.get(ledger).installed, calls: byId.get(ledger).calls }, { installed: false, calls: 0 });
});

test('the world route\'s address-literal crossings become escapes of their own protocol', async () => {
  const { source, inventory, plan, checkpointDirectory } = await fixture();
  const admitted = admitNetworkWorld({ source, networkWorld: { inventory, plan, stateMachines: { [contract.digest]: contract } }, repositoryIntake, capabilities: { checkpointDirectory, secretStore } });
  const events = parseGatewayLog([
    { pwnet: 1, event: 'escape', protocol: 'tls', authority: '203.0.113.7:443', port: 443, serverName: 'api.payments.example.com', reason: 'address-literal' },
    { pwnet: 1, event: 'escape', protocol: 'tls', authority: '203.0.113.7:443', port: 443, serverName: null, reason: 'address-literal' },
    { pwnet: 1, event: 'escape', protocol: 'udp', authority: '192.0.2.1:123', port: 123, bytes: 4, reason: 'address-literal' },
    { pwnet: 1, event: 'escape', protocol: 'tcp', authority: '[2001:db8::7]:5432', port: 5432, serverName: null, reason: 'address-literal' },
    { pwnet: 1, event: 'escape', protocol: 'icmp', authority: '203.0.113.7:8', port: 8, type: 8, code: 0, reason: 'address-literal' },
    { pwnet: 1, event: 'escape', protocol: 'icmp', authority: '[2001:db8::7]:128', port: 128, type: 128, code: 0, reason: 'address-literal' },
    { pwnet: 1, event: 'escape', protocol: 'tcp', authority: '172.18.0.2:9999', port: 9999, serverName: null, reason: 'gateway-port-unserved' },
    { pwnet: 1, event: 'escape', protocol: 'udp', authority: '172.18.0.2:9999', port: 9999, bytes: 2, reason: 'gateway-port-unserved' },
  ].map(item => JSON.stringify(item)).join('\n'));
  const receipt = networkWorldReceipt({ admitted, events });
  assert.deepEqual(receipt.escapes.map(escape => [escape.coordinate.protocol, escape.coordinate.authority, escape.disposition, escape.attempts]).sort(), [
    ['icmp', '203.0.113.7:8', 'denied', 1], ['icmp', '[2001:db8::7]:128', 'denied', 1], ['tcp', '172.18.0.2:9999', 'denied', 1], ['tcp', '[2001:db8::7]:5432', 'denied', 1],
    ['tls', '203.0.113.7:443', 'denied', 2], ['udp', '172.18.0.2:9999', 'denied', 1], ['udp', '192.0.2.1:123', 'denied', 1]]);
});

test('admission refuses invented boundaries, mismatched models and other tiers', async () => {
  const { source, inventory, plan, checkpointDirectory } = await fixture();
  const admit = (networkWorld, capabilities = { checkpointDirectory, secretStore }) => admitNetworkWorld({ source, networkWorld, repositoryIntake, capabilities });
  // A sealed inventory whose candidate the pinned source does not prove.
  const anchor = { path: 'cmd/rates/main.go', startLine: 6, endLine: 6, sourceDigest: `sha256:${'0'.repeat(64)}` };
  const invented = sealBoundaryInventory({ source: inventory.source, entry: inventory.entry, adapter: inventory.adapter, gaps: [], candidates: [{ tier: 'network', coordinate: { kind: 'network', protocol: 'https', authority: 'api.invented.example.com:443' }, anchors: [anchor], operations: ['/x'], capabilities: ['respond'], completeness: 'exact', openFindings: [] }] });
  assert.throws(() => admit({ inventory: invented, plan: { ...plan, inventoryDigest: invented.digest, cuts: [{ candidateId: invented.candidates[0].id, operations: ['/x'], capabilities: ['respond'], controlId: 'rates' }], networkModels: [plan.networkModels[0]] }, stateMachines: { [contract.digest]: contract } }), /not reproduced by discovery/);
  // A candidate id the inventory does not contain is refused by plan admission itself.
  assert.throws(() => admit({ inventory, plan: { ...plan, cuts: [{ ...plan.cuts[0], candidateId: `BND-${'f'.repeat(32)}` }], networkModels: [plan.networkModels[0]] }, stateMachines: { [contract.digest]: contract } }), /not in the inventory/);
  const other = ratesContract({ name: 'other' });
  assert.throws(() => admit({ inventory, plan, stateMachines: { [contract.digest]: other } }), /does not compile to the digest/);
  assert.throws(() => admit({ inventory, plan, stateMachines: { [contract.digest]: ratesContract({ path: '/v2/rates' }) } }), /does not compile|does not answer/);
  assert.throws(() => admit({ inventory, plan: { ...plan, inputs: { ...plan.inputs, env: { RATES_URL: 'https://x.example.com' } } }, stateMachines: { [contract.digest]: contract } }), /network cuts only/);
  assert.throws(() => admit({ inventory, plan, stateMachines: { [contract.digest]: contract } }, { checkpointDirectory }), /SecretStore admission key/);
  assert.throws(() => admitNetworkWorld({ source: { ...source, revision: 'f'.repeat(40) }, networkWorld: { inventory, plan }, repositoryIntake }), /different revision/);
  assert.equal(validateBoundaryInventory(inventory).digest, inventory.digest);
});

test('CA trust reaches every runtime family through its system store and its own switches', () => {
  const volume = 'pw-world-trust';
  for (const runtime of ['container', 'dotnet', 'go', 'jvm', 'node', 'php', 'python', 'ruby', 'rust']) {
    const injection = networkTrustInjection({ runtime, stores: [{ directory: '/etc/ssl/certs', subpath: 'stores/0' }], volume });
    assert.equal(injection.environment.SSL_CERT_FILE, '/worlds/network-trust/bundle.pem');
    assert.equal(injection.environment.NODE_EXTRA_CA_CERTS, '/worlds/network-trust/ca.pem');
    assert.equal(injection.environment.REQUESTS_CA_BUNDLE, '/worlds/network-trust/bundle.pem');
    assert.match(injection.environment.JAVA_TOOL_OPTIONS, /-Djavax\.net\.ssl\.trustStore=\/worlds\/network-trust\/truststore\.jks -Djavax\.net\.ssl\.trustStoreType=JKS /);
    assert.ok(injection.mounts.includes('type=volume,src=pw-world-trust,dst=/etc/ssl/certs,volume-subpath=stores/0,readonly'));
    assert.deepEqual(injection.profile.findings, []);
  }
  const kept = networkTrustInjection({ runtime: 'jvm', imageEnv: ['JAVA_TOOL_OPTIONS=-Xmx256m'], stores: [], volume });
  assert.deepEqual(kept.profile.findings.map(finding => finding.code), ['system-trust-store-absent']);
  assert.match(kept.environment.JAVA_TOOL_OPTIONS, /^-Xmx256m -Djavax/);
  const rust = networkTrustInjection({ runtime: 'rust', stores: [{ directory: '/etc/ssl/certs', subpath: 'stores/0' }], cargoLock: '[[package]]\nname = "webpki-roots"\n', volume });
  assert.deepEqual(rust.profile.findings.map(finding => finding.code), ['trust-compiled-in']);
  // Programs whose compiled-in root the world substituted trust the world CA: the entry, a helper it execs and a
  // library it loads each get their world copy, bound read-only over the file from the world volume's host directory.
  const digests = { before: `sha256:${'1'.repeat(64)}`, after: `sha256:${'2'.repeat(64)}` }, occurrences = { subject: 1, spki: 1 };
  const programs = [{ path: '/worlds-app', role: 'entry', displaced: 'C=US, O=Amazon, CN=Amazon Root CA 1', occurrences, ...digests },
    { path: '/usr/libexec/rates-fetch', role: 'executable', displaced: 'C=US, O=Amazon, CN=Amazon Root CA 1', occurrences, ...digests },
    { path: '/usr/lib/librates_tls.so', role: 'shared-object', displaced: 'C=US, O=Amazon, CN=Amazon Root CA 1', occurrences, ...digests }];
  const source = '/var/lib/docker/volumes/pw-world-trust/_data/programs';
  const substituted = networkTrustInjection({ runtime: 'go', stores: [{ directory: '/etc/ssl/certs', subpath: 'stores/0' }], cargoLock: '[[package]]\nname = "webpki-roots"\n', volume, compiledRoots: { status: 'substituted', programs, unreached: [] }, programSource: source });
  assert.deepEqual(substituted.profile.findings, []);
  assert.ok(substituted.profile.mechanisms.includes('compiled-root-substitution'));
  assert.deepEqual(substituted.profile.compiledRoots, programs);
  assert.deepEqual(substituted.mounts.slice(-3), [`type=bind,src=${source}/0,dst=/worlds-app,readonly`, `type=bind,src=${source}/1,dst=/usr/libexec/rates-fetch,readonly`, `type=bind,src=${source}/2,dst=/usr/lib/librates_tls.so,readonly`]);
  assert.throws(() => networkTrustInjection({ runtime: 'rust', volume, compiledRoots: { status: 'substituted', programs, unreached: [] } }), /host directory of the world volume/);
  assert.throws(() => networkTrustInjection({ runtime: 'rust', volume, compiledRoots: { status: 'substituted', programs: [{ ...programs[0], path: '/app,dst=/etc/passwd' }], unreached: [] }, programSource: source }), /substitutions are invalid/);
  // A file that carries a root the world could not substitute is named, whatever the runtime, and so is an image it could not read.
  const partly = networkTrustInjection({ runtime: 'node', stores: [{ directory: '/etc/ssl/certs', subpath: 'stores/0' }], volume, compiledRoots: { status: 'substituted', programs: programs.slice(0, 1), unreached: [{ path: '/usr/lib/libnative.so', reason: 'it carries no public root shaped like C=US, O=Amazon, CN=Amazon Root CA 1, whose shape the world CA takes' }] }, programSource: source });
  assert.deepEqual(partly.profile.findings.map(finding => finding.code), ['trust-compiled-in']);
  assert.match(partly.profile.findings[0].detail, /\/usr\/lib\/libnative\.so: it carries no public root shaped like/);
  const unread = networkTrustInjection({ runtime: 'python', stores: [{ directory: '/etc/ssl/certs', subpath: 'stores/0' }], volume, compiledRoots: { status: 'failed', reason: 'Container export timed out', programs: [], unreached: [] } });
  assert.match(unread.profile.findings.find(finding => finding.code === 'trust-compiled-in').detail, /could not read the image for them \(Container export timed out\)/);
  // A Rust build that links webpki-roots, with no file found to substitute in (a packed binary), is still named.
  const none = networkTrustInjection({ runtime: 'rust', stores: [], cargoLock: '[[package]]\nname = "webpki-roots"\n', volume, compiledRoots: { status: 'none', programs: [], unreached: [] } });
  assert.match(none.profile.findings.find(finding => finding.code === 'trust-compiled-in').detail, /links webpki-roots, but no file of the image carries/);
  // The world's only route is part of the profile; a host that cannot install it names the gap.
  assert.equal(kept.profile.route, 'gateway-only-route');
  const unrouted = networkTrustInjection({ runtime: 'go', stores: [{ directory: '/etc/ssl/certs', subpath: 'stores/0' }], volume, route: { state: 'unavailable', reason: 'transparent-proxy-unsupported' } });
  assert.equal(unrouted.profile.route, 'unavailable');
  assert.deepEqual(unrouted.profile.findings.map(finding => finding.code), ['address-egress-unobserved']);
  assert.match(unrouted.profile.findings[0].detail, /transparent-proxy-unsupported/);
  // The profile names how the route took crossings, and what it could not reach on this host.
  assert.equal(kept.profile.routeMechanism, 'tproxy');
  const tun = networkTrustInjection({ runtime: 'go', stores: [{ directory: '/etc/ssl/certs', subpath: 'stores/0' }], volume, route: { state: 'gateway-only-route', mechanism: 'tun', icmp: true, ipv6: true } });
  assert.deepEqual([tun.profile.route, tun.profile.routeMechanism, tun.profile.findings], ['gateway-only-route', 'tun', []]);
  const partial = networkTrustInjection({ runtime: 'go', stores: [{ directory: '/etc/ssl/certs', subpath: 'stores/0' }], volume, route: { state: 'gateway-only-route', mechanism: 'tproxy', icmp: false, ipv6: false } });
  assert.deepEqual(partial.profile.findings.map(finding => finding.code), ['icmp-egress-unobserved', 'ipv6-egress-unobserved']);
  assert.equal(unrouted.profile.routeMechanism, undefined);
  assert.throws(() => networkTrustInjection({ runtime: 'go', volume, route: { state: 'gateway-only-route', mechanism: 'proxy', icmp: true, ipv6: true } }), /route state is invalid/);
  assert.throws(() => networkTrustInjection({ runtime: 'go', volume, route: { state: 'gateway-only-route', mechanism: 'tun' } }), /route state is invalid/);
  assert.throws(() => networkTrustInjection({ runtime: 'go', volume, route: { state: 'direct' } }), /route state is invalid/);
  assert.throws(() => networkTrustInjection({ runtime: 'cobol', volume }), /Unknown runtime family/);
  assert.throws(() => networkTrustInjection({ runtime: 'go', stores: [{ directory: '/etc', subpath: 'stores/0' }], volume }), /known system stores/);
});

test('a run whose clock answered an instant outside the certificate window names the gap', () => {
  const window = { notBefore: '2023-12-31T00:00:00.000Z', notAfter: '2024-03-01T00:00:00.000Z' };
  const trust = networkTrustInjection({ runtime: 'go', stores: [{ directory: '/etc/ssl/certs', subpath: 'stores/0' }], volume: 'pw-trust', certificateWindow: window }).profile;
  assert.deepEqual(trust.certificateWindow, window);
  const day = 86_400_000, clock = { start: '2024-01-01T00:00:00.000Z', stepMs: day, reads: 120 };
  // Forty reads end on 9 February: inside the window, the profile is unchanged.
  assert.equal(networkTrustAfterRun(trust, { clock, wallAnswers: 40 }), trust);
  assert.equal(networkTrustAfterRun(trust, { clock: null, wallAnswers: 0 }), trust);
  // Ninety reads end on 30 March, past the window: TLS there cannot verify, and the gap is named.
  const outside = networkTrustAfterRun(trust, { clock, wallAnswers: 90 });
  assert.deepEqual(outside.findings.map(finding => finding.code), ['clock-outside-certificate-window']);
  assert.match(outside.findings[0].detail, /2024-03-30T00:00:00.000Z/);
  assert.notEqual(outside.digest, trust.digest);
  assert.throws(() => networkTrustAfterRun(trust, { clock, wallAnswers: -1 }), /answers/);
});

test('network discovery offers each exact candidate only the stand-ins its admission would accept', async () => {
  const { inventory, checkpointDirectory, byAuthority } = await fixture();
  const other = ratesContract({ name: 'other-paths', path: '/v2/other' });
  const emulatorCatalog = { list: () => ['sha256:' + 'a'.repeat(64), 'sha256:' + 'b'.repeat(64)], get: id => ({ contract: id.endsWith('a') ? contract : other }) };
  const discovery = networkWorldDiscovery({ inventory, capabilities: { checkpointDirectory, secretStore, emulatorCatalog } });
  assert.equal(discovery.kind, 'WorldsNetworkWorldDiscovery');
  assert.deepEqual(discovery.mechanisms, { network: 'dns-gateway' });
  assert.equal(discovery.inventory.digest, inventory.digest);
  const rates = discovery.standIns.find(item => item.candidateId === byAuthority(`${RATES}:443`).id);
  const ledger = discovery.standIns.find(item => item.candidateId === byAuthority(`${LEDGER}:443`).id);
  // A state machine and an emulator answer HTTPS; the catalogue model that does not answer /v1/rates is not offered.
  assert.deepEqual(rates, { candidateId: byAuthority(`${RATES}:443`).id, protocol: 'https', authority: `${RATES}:443`, operations: ['/v1/rates'], stateMachine: true, emulators: [{ reference: 'sha256:' + 'a'.repeat(64), name: 'rates-world', operations: ['GET /v1/rates'] }], replays: [] });
  // gRPC is answered only by a replay this host sealed for that authority and method.
  assert.equal(ledger.stateMachine, false);
  assert.deepEqual(ledger.emulators, []);
  assert.deepEqual(ledger.replays.map(item => [item.transport, item.operation]), [['grpc', METHOD]]);
  // Without the host key no sealed gRPC replay can be admitted, so none is offered.
  const keyless = networkWorldDiscovery({ inventory, capabilities: { checkpointDirectory } });
  assert.deepEqual(keyless.standIns.find(item => item.candidateId === ledger.candidateId).replays, []);
  assert.deepEqual(keyless.standIns.find(item => item.candidateId === rates.candidateId).emulators, []);
});

test('a bound cut sets its key on the application and is installed only when the created container carries it', { skip: WIN_SKIP }, async t => {
  const source = await repository({ 'app.py': 'import os, requests\nBASE = os.environ["RATES_URL"]\nrequests.get(BASE + "/v1/rates")\n' });
  const inventory = discoverNetworkBoundaryInventory({ ...source, entry: { path: 'app.py', symbol: null } });
  const [candidate] = inventory.candidates;
  assert.deepEqual(candidate.bindings, [{ source: 'env', key: 'RATES_URL', value: 'https://rates-url.env.worlds.invalid' }]);
  const plan = { kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: { arguments: [], argv: [], env: {}, stdin: null, files: [] }, cuts: [{ candidateId: candidate.id, operations: ['/v1/rates'], capabilities: ['respond'], controlId: 'rates' }], controls: null, networkModels: [{ id: 'rates', kind: 'state-machine', reference: contract.digest }], clock: null, randomSeed: null };
  const admitted = admitNetworkWorld({ source, networkWorld: { inventory, plan, stateMachines: { [contract.digest]: contract } }, repositoryIntake, capabilities: {} });
  assert.deepEqual(admitted.bindings.map(({ key, value }) => [key, value]), [['RATES_URL', 'https://rates-url.env.worlds.invalid']]);
  assert.deepEqual(admitted.routes.map(route => [route.hostname, route.port]), [['rates-url.env.worlds.invalid', 443]]);
  // Discovery must reproduce the binding: an inventory naming another key is refused.
  const { id: _id, ...renamedCandidate } = { ...candidate, bindings: [{ source: 'env', key: 'OTHER_URL', value: candidate.bindings[0].value }] };
  const renamed = sealBoundaryInventory({ source: inventory.source, entry: inventory.entry, adapter: inventory.adapter, gaps: inventory.gaps, candidates: [renamedCandidate] });
  assert.throws(() => admitNetworkWorld({ source, networkWorld: { inventory: renamed, plan: { ...plan, inventoryDigest: renamed.digest }, stateMachines: { [contract.digest]: contract } }, repositoryIntake, capabilities: {} }), /not reproduced by discovery/);
  // The gateway serves the world-owned name like any other.
  const material = await createOwnedTlsMaterial({ directory: root, worldId: 'bound', hostnames: ['rates-url.env.worlds.invalid'] });
  const tls = { certificatePem: await readFile(material.certPath, 'utf8'), privateKeyPem: await readFile(material.keyPath, 'utf8') }, ca = await readFile(material.caPath, 'utf8');
  const prepared = prepareNetworkWorldGateway({ admitted, tls, network: 'pw-test', worldId: 'world-bound' });
  const lines = [];
  const gateway = await startNetworkWorldGateway({ config: prepared.config, keys: prepared.keys, host: '127.0.0.1', dnsPort: 0, address: '10.1.2.5', stateDirectory: join(root, 'bound-state'), log: value => lines.push(JSON.stringify(value)), bind: () => 0 });
  t.after(() => gateway.close());
  const answer = await new Promise((resolve, reject) => httpsRequest({ host: '127.0.0.1', port: gateway.ports[443], servername: 'rates-url.env.worlds.invalid', ca, path: '/v1/rates', headers: { host: 'rates-url.env.worlds.invalid' } }, response => { const chunks = []; response.on('data', chunk => chunks.push(chunk)); response.on('end', () => resolve(JSON.parse(Buffer.concat(chunks)))); }).on('error', reject).end());
  assert.deepEqual(answer, { base: 'EUR', quote: 'USD', rate: 1.1 });
  const events = parseGatewayLog(lines.join('\n'));
  const observed = observeBindings(['PATH=/usr/bin', 'RATES_URL=https://rates-url.env.worlds.invalid'], admitted.bindings).map(item => ({ pwnet: 1, event: 'binding', ...item }));
  assert.deepEqual(networkWorldReceipt({ admitted, events: [...events, ...observed] }).cuts.map(cut => [cut.installed, cut.calls]), [[true, 1]]);
  // Not observed (an image or command that overrode the key): the cut was not installed.
  const overridden = observeBindings(['RATES_URL=https://api.rates.example.com'], admitted.bindings).map(item => ({ pwnet: 1, event: 'binding', ...item }));
  assert.deepEqual(networkWorldReceipt({ admitted, events: [...events, ...overridden] }).cuts.map(cut => [cut.installed, cut.calls]), [[false, 0]]);
  // The evidence route names the binding, and the contract re-admits it.
  const evidence = networkWorldEvidence({ admitted, events: [...events, ...observed], trust: networkTrustInjection({ runtime: 'python', stores: [], volume: 'pw-trust' }).profile });
  assert.deepEqual(evidence.routes[0].bindings, candidate.bindings);
  assert.deepEqual(networkCutOutcomes(validateNetworkWorldEvidence(evidence, { plan, inventory }), Date.now()).cuts[0].bindings, [{ key: 'RATES_URL', value: 'https://rates-url.env.worlds.invalid' }]);
  // Discovery offers the binding with the candidate, so the author and reviewer see it.
  assert.deepEqual(networkWorldDiscovery({ inventory }).standIns[0].bindings, candidate.bindings);
});

test('a plain-HTTP cut on an address is answered by its Host and installed only when the world route hands it over', { skip: WIN_SKIP }, async t => {
  const source = await repository({ 'main.go': 'package main\n\nimport "net/http"\n\nfunc main() { http.Get("http://10.0.0.7:8080/v1/rates") }\n' });
  const inventory = discoverNetworkBoundaryInventory({ ...source, entry: { path: 'main.go', symbol: null } });
  const [candidate] = inventory.candidates;
  assert.deepEqual(candidate.coordinate, { kind: 'network', protocol: 'http', authority: '10.0.0.7:8080' });
  const plan = { kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: { arguments: [], argv: [], env: {}, stdin: null, files: [] }, cuts: [{ candidateId: candidate.id, operations: ['/v1/rates'], capabilities: ['respond'], controlId: 'rates' }], controls: null, networkModels: [{ id: 'rates', kind: 'state-machine', reference: contract.digest }], clock: null, randomSeed: null };
  const admitted = admitNetworkWorld({ source, networkWorld: { inventory, plan, stateMachines: { [contract.digest]: contract } }, repositoryIntake, capabilities: {} });
  const material = await createOwnedTlsMaterial({ directory: root, worldId: 'address', hostnames: ['gateway.worlds.invalid'] });
  const tls = { certificatePem: await readFile(material.certPath, 'utf8'), privateKeyPem: await readFile(material.keyPath, 'utf8') };
  const prepared = prepareNetworkWorldGateway({ admitted, tls, network: 'pw-test', worldId: 'world-address' });
  const lines = [];
  const gateway = await startNetworkWorldGateway({ config: prepared.config, keys: prepared.keys, host: '127.0.0.1', dnsPort: 0, address: '10.1.2.6', stateDirectory: join(root, 'address-state'), log: value => lines.push(JSON.stringify(value)), bind: () => 0 });
  t.after(() => gateway.close());
  const { request: httpRequest } = await import('node:http');
  const answer = await new Promise((resolve, reject) => httpRequest({ host: '127.0.0.1', port: gateway.ports[8080], path: '/v1/rates', headers: { host: '10.0.0.7:8080' } }, response => { const chunks = []; response.on('data', chunk => chunks.push(chunk)); response.on('end', () => resolve(JSON.parse(Buffer.concat(chunks)))); }).on('error', reject).end());
  assert.deepEqual(answer, { base: 'EUR', quote: 'USD', rate: 1.1 });
  const events = parseGatewayLog(lines.join('\n'));
  assert.deepEqual(networkWorldReceipt({ admitted, events: [...events, { pwnet: 1, event: 'route-ready', addressRoutes: ['10.0.0.7:8080'] }] }).cuts.map(cut => [cut.installed, cut.calls]), [[true, 1]]);
  // Without a world route (no transparent proxy) an address cut is never installed.
  assert.deepEqual(networkWorldReceipt({ admitted, events }).cuts.map(cut => [cut.installed, cut.calls]), [[false, 0]]);
  // Encrypted protocols to an address stay gaps: discovery offers no candidate for them.
  const encrypted = await repository({ 'main.go': 'package main\n\nfunc main() { http.Get("https://10.0.0.7/v1/rates") }\n' });
  assert.deepEqual(discoverNetworkBoundaryInventory({ ...encrypted, entry: { path: 'main.go', symbol: null } }).candidates, []);
});

test('a reviewed observation is re-derived from the pinned source before its cut is installed', async () => {
  const source = await repository({ 'app.py': 'import os, requests\nrequests.get(f"https://{os.environ[\'TENANT\']}.tenants.example.com/x")\n' });
  const observed = [{ protocol: 'https', authority: 'acme.tenants.example.com:443', receiptDigest: `sha256:${'e'.repeat(64)}`, attempts: 2, callers: [{ path: 'app.py', line: 2 }] }];
  const inventory = discoverNetworkBoundaryInventory({ ...source, entry: { path: 'app.py', symbol: null }, observed });
  const [candidate] = inventory.candidates;
  const plan = { kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: { arguments: [], argv: [], env: {}, stdin: null, files: [] }, cuts: [{ candidateId: candidate.id, operations: ['/*'], capabilities: ['respond'], controlId: 'tenant' }], controls: null, networkModels: [{ id: 'tenant', kind: 'state-machine', reference: contract.digest }], clock: null, randomSeed: null };
  const admitted = admitNetworkWorld({ source, networkWorld: { inventory, plan, stateMachines: { [contract.digest]: contract } }, repositoryIntake, capabilities: {} });
  assert.deepEqual(admitted.routes.map(route => [route.hostname, route.port]), [['acme.tenants.example.com', 443]]);
  // The same observation claimed for a line that source proves is refused: discovery does not reproduce it.
  const moved = await repository({ 'app.py': 'import requests\nrequests.get("https://acme.tenants.example.com/x")\n' });
  const { id: _id, ...body } = candidate;
  const forged = sealBoundaryInventory({ source: { ...inventory.source, revision: moved.revision }, entry: inventory.entry, adapter: inventory.adapter, gaps: [], candidates: [body] });
  assert.throws(() => admitNetworkWorld({ source: moved, networkWorld: { inventory: forged, plan: { ...plan, inventoryDigest: forged.digest }, stateMachines: { [contract.digest]: contract } }, repositoryIntake, capabilities: {} }), /not reproduced by discovery/);
});

test('a cut is re-admitted whatever order its anchors are listed in', async () => {
  // Lines 3, 6, 18 and 25: a sealed inventory orders them canonically, discovery by number.
  const lines = Array.from({ length: 25 }, () => '');
  lines[2] = 'import os, requests'; lines[5] = 'BASE = os.environ["RATES_URL"]'; lines[17] = 'def quote():'; lines[24] = '    return requests.get(BASE + "/v1/rates")';
  const source = await repository({ 'app.py': `${lines.join('\n')}\n` });
  const inventory = discoverNetworkBoundaryInventory({ ...source, entry: { path: 'app.py', symbol: null } });
  const [candidate] = inventory.candidates;
  assert.notDeepEqual(candidate.anchors.map(anchor => anchor.startLine), [...candidate.anchors.map(anchor => anchor.startLine)].sort((left, right) => left - right));
  const plan = { kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: { arguments: [], argv: [], env: {}, stdin: null, files: [] }, cuts: [{ candidateId: candidate.id, operations: ['/v1/rates'], capabilities: ['respond'], controlId: 'rates' }], controls: null, networkModels: [{ id: 'rates', kind: 'state-machine', reference: contract.digest }], clock: null, randomSeed: null };
  assert.equal(admitNetworkWorld({ source, networkWorld: { inventory, plan, stateMachines: { [contract.digest]: contract } }, repositoryIntake, capabilities: {} }).routes.length, 1);
});
