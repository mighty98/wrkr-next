import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { assuranceDigest } from '@thewrkr/worlds';
import { sealBoundaryInventory } from '@thewrkr/worlds/boundary-inventory';
import { sealWorldExecutionReceipt } from '@thewrkr/worlds/world-receipt';
import { STORAGE_BOUNDARY_ADAPTER, discoverStorageBoundaryInventory } from '@thewrkr/worlds/storage-boundary-discovery';
import { discoverNetworkBoundaryInventory } from '@thewrkr/worlds/network-boundary-discovery';
import { STORAGE_ENGINE_PROFILES, admitStorageWorld, storageProfileBasis } from '@thewrkr/worlds/storage-world';
import { NETWORK_WORLD_MECHANISMS, admitNetworkWorldPlan } from '@thewrkr/worlds/network-world';
import { admitProcessWorldPlan } from '@thewrkr/worlds/process-world';
import { admitComposedWorld, composedWorldEvidence } from '@thewrkr/worlds/composed-world';
import { admitStorageWorldIntent, verifyStorageWorldDiscovery, verifyStorageWorldResult } from '../dist/service/storage-world-admission.js';
import { verifyComposedWorldResult } from '../dist/service/composed-world-verification.js';
import { trustedProcessWorldAdapter, verifyProcessWorldDiscovery } from '../dist/service/process-world-verification.js';
import { WorldsDaemonExecutionPort } from '../dist/service/resolve-worlds-executor.js';

const digest = letter => `sha256:${letter.repeat(64)}`;
const entryPath = 'cmd/app/main.go';
let root, revision, inventory, postgres, s3, plan, world;
const users = { kind: 'sql-rows', tables: [{ name: 'users', rows: [{ id: 1, email: 'ada@example.test' }] }] };
const reports = { kind: 'objects', buckets: [{ name: 'reports', objects: [{ key: '2024/jan.txt', content: 'total=3\n', contentType: 'text/plain' }] }] };
const schema = { kind: 'sql', tables: [{ name: 'users', columns: [
  { name: 'email', type: 'text', nullable: false, hasDefault: false, generated: false },
  { name: 'id', type: 'integer', nullable: false, hasDefault: true, generated: false },
] }] };

test.before(async () => {
  root = await mkdtemp(join(tmpdir(), 'resolve-storage-world-'));
  const files = {
    'go.mod': 'module example.com/app\n\ngo 1.22\n\nrequire (\n\tgithub.com/lib/pq v1.10.9\n\tgithub.com/aws/aws-sdk-go-v2/service/s3 v1.50.0\n)\n',
    [entryPath]: 'package main\n\nimport (\n\t"net/http"\n\t"os"\n)\n\nfunc main() {\n\tdb := os.Getenv("DATABASE_URL")\n\tbucket := os.Getenv("S3_ENDPOINT")\n\thttp.Get("https://api.rates.example.com/v1/rates")\n\tprintln(db, bucket)\n}\n',
    'db/schema.sql': 'CREATE TABLE users (id serial PRIMARY KEY, email text NOT NULL);\n',
  };
  for (const [path, body] of Object.entries(files)) { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), body); }
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'fixture');
  revision = git('rev-parse', 'HEAD');
  inventory = discoverStorageBoundaryInventory({ repository: root, revision, entry: { path: entryPath, symbol: null } });
  postgres = inventory.candidates.find(candidate => candidate.coordinate.engine === 'postgres');
  s3 = inventory.candidates.find(candidate => candidate.coordinate.engine === 's3');
  plan = { kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: { arguments: [], argv: [], env: {}, stdin: null, files: [] },
    cuts: [postgres, s3].map(candidate => ({ candidateId: candidate.id, operations: ['*'], capabilities: ['observe', 'seed'], controlId: null })), controls: null, networkModels: [], clock: null, randomSeed: null };
  world = { inventory, plan, datasets: { [postgres.id]: users, [s3.id]: reports } };
});
test.after(async () => { await rm(root, { recursive: true, force: true }); });

const profile = id => ({ ...STORAGE_ENGINE_PROFILES.find(item => item.id === id) });
const run = commands => ({ startDigest: digest('1'), finalDigest: digest('2'), commands, commandsDigest: digest('3'), diff: { added: 1, removed: 0, groups: [{ name: 'users', added: 1, removed: 0 }] } });
function engines() {
  return [
    { cutId: postgres.id, engine: 'postgres', profile: profile('postgres-18'), declared: null, match: 'default', binding: { env: ['DATABASE_URL'], hosts: ['db'] },
      schema: { tool: 'sql-files', applier: 'engine-client', migrationsDigest: digest('4'), digest: assuranceDigest(schema), definition: schema }, seed: { datasetDigest: assuranceDigest(users), records: 1 }, runs: [run(4), run(4)], observation: 'commands', clock: { mechanism: 'engine-preload-guest', wall: 'frozen', instants: ['2030-01-02T03:04:05.000Z'], guestDigest: digest('6'), installed: true } },
    { cutId: s3.id, engine: 's3', profile: profile('minio-2026.08'), declared: null, match: 'default', binding: { env: ['S3_ENDPOINT'], hosts: ['s3'] },
      schema: { tool: null, applier: null, migrationsDigest: null, digest: assuranceDigest({ kind: 'schemaless' }), definition: { kind: 'schemaless' } }, seed: { datasetDigest: assuranceDigest(reports), records: 1 }, runs: [run(2), run(2)], observation: 'commands', clock: null },
  ];
}
function storageEvidence({ mutate = list => list, basis = {} } = {}) {
  const admitted = admitStorageWorld(world);
  const list = mutate(engines());
  const receipt = sealWorldExecutionReceipt({ planDigest: admitted.admission.planDigest, inventoryDigest: admitted.admission.inventoryDigest, adapter: admitted.admission.adapter,
    cuts: list.map(entry => ({ candidateId: entry.cutId, mechanism: 'engine-container', basis: basis[entry.cutId] ?? storageProfileBasis(entry.profile, entry.declared?.product ?? null), calibration: null, installed: true, calls: entry.runs[0].commands, unused: [], unexpected: [], evidenceDigest: assuranceDigest(entry) })), escapes: [] }, admitted.admission);
  return { kind: 'WorldsStorageWorldEvidence', version: 1, admittedDigest: admitted.digest, planDigest: admitted.admission.planDigest, inventoryDigest: admitted.admission.inventoryDigest, engines: list, receipt, logDigest: digest('5') };
}
const intent = (storageWorld, driverId = 'repository-runtime') => ({ nodes: [{ id: 'execute', driverId, input: { scriptPath: entryPath, storageWorld } }] });
const graph = () => ({ fileReceipts: [], nodes: [
  { id: 'database:users', kind: 'database', name: 'unknown:row:users@cmd/app/main.go', owner: null, authority: null, evidencePaths: [entryPath] },
  { id: 'cache:k', kind: 'cache', name: 'unknown:cache:k@cmd/app/main.go', owner: null, authority: null, evidencePaths: [entryPath] },
] });

function discoveryAnswer(edit = offers => offers) {
  const offers = [
    { candidateId: postgres.id, engine: 'postgres', dsnEnv: 'DATABASE_URL', profile: profile('postgres-18'), declared: null, match: 'default', basis: 'engine', dataset: 'sql-rows',
      binding: { env: ['DATABASE_URL'], hosts: ['db'] }, schema: { tool: 'sql-files', applier: 'engine-client', files: 1, preview: schema } },
    { candidateId: s3.id, engine: 's3', dsnEnv: 'S3_ENDPOINT', profile: profile('minio-2026.08'), declared: null, match: 'default', basis: 'emulator', dataset: 'objects',
      binding: { env: ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'S3_ENDPOINT'], hosts: ['s3'] }, schema: { tool: null, applier: null, files: 0, preview: { kind: 'schemaless' } } },
  ];
  return { kind: 'WorldsStorageWorldDiscovery', version: 1, inventory, mechanisms: { storage: 'engine-container' }, engines: edit(offers) };
}

test('boundary discovery storage answers are trusted only from the bundled storage discovery and re-checked against their declarations', () => {
  const request = { revision, entryPath };
  const verified = verifyStorageWorldDiscovery(discoveryAnswer(), request);
  assert.equal(verified.inventory.digest, inventory.digest);
  assert.deepEqual(verified.engines.map(item => [item.engine, item.profile.id, item.match, item.basis, item.dataset]), [['postgres', 'postgres-18', 'default', 'engine', 'sql-rows'], ['s3', 'minio-2026.08', 'default', 'emulator', 'objects']]);
  assert.throws(() => verifyStorageWorldDiscovery(discoveryAnswer(), { revision: 'f'.repeat(40), entryPath }), /different entry or revision/);
  assert.throws(() => verifyStorageWorldDiscovery(discoveryAnswer(), { revision, entryPath: 'other.go' }), /different entry or revision/);
  const forged = sealBoundaryInventory({ source: inventory.source, entry: inventory.entry, adapter: { ...inventory.adapter, implementationDigest: digest('0') }, candidates: inventory.candidates.map(({ id: _id, ...candidate }) => candidate), gaps: inventory.gaps });
  assert.throws(() => verifyStorageWorldDiscovery({ ...discoveryAnswer(), inventory: forged }, request), /untrusted storage discovery/);
  assert.throws(() => verifyStorageWorldDiscovery({ ...discoveryAnswer(), mechanisms: { storage: 'process-input' } }, request), /mechanism/);
  const edit = change => discoveryAnswer(offers => { change(offers); return offers; });
  assert.throws(() => verifyStorageWorldDiscovery(edit(offers => { offers[0].candidateId = `BND-${'f'.repeat(32)}`; }), request), /not an exact storage candidate/);
  assert.throws(() => verifyStorageWorldDiscovery(edit(offers => { offers[1] = offers[0]; }), request), /more than once/);
  assert.throws(() => verifyStorageWorldDiscovery(edit(offers => { offers[0].dsnEnv = 'PGHOST'; }), request), /differs from its candidate/);
  // Profile, match, basis and dataset are recomputed from the declaration.
  assert.throws(() => verifyStorageWorldDiscovery(edit(offers => { offers[0].profile = profile('postgres-17'); }), request), /declaration does not select/);
  assert.throws(() => verifyStorageWorldDiscovery(edit(offers => { offers[0].profile = { ...offers[0].profile, image: `postgres:18@${digest('0')}` }; }), request), /pinned engine profiles/);
  assert.throws(() => verifyStorageWorldDiscovery(edit(offers => { offers[0].match = 'declared-version'; }), request), /declaration does not select/);
  assert.throws(() => verifyStorageWorldDiscovery(edit(offers => { offers[1].basis = 'engine'; }), request), /basis/);
  assert.throws(() => verifyStorageWorldDiscovery(edit(offers => { offers[0].basis = 'live'; }), request), /basis/);
  assert.throws(() => verifyStorageWorldDiscovery(edit(offers => { offers[0].dataset = 'documents'; }), request), /dataset/);
  assert.throws(() => verifyStorageWorldDiscovery(edit(offers => { offers[0].binding = { env: ['PGHOST'], hosts: ['db'] }; }), request), /through DATABASE_URL/);
  assert.throws(() => verifyStorageWorldDiscovery(edit(offers => { offers[0].binding = { env: ['DATABASE_URL'], hosts: [] }; }), request), /through DATABASE_URL/);
  assert.throws(() => verifyStorageWorldDiscovery(edit(offers => { offers[1].binding = { env: ['S3_ENDPOINT', 'AWS_ACCESS_KEY_ID'], hosts: ['s3'] }; }), request), /through S3_ENDPOINT/);
  assert.throws(() => verifyStorageWorldDiscovery(edit(offers => { offers[0].schema = { ...offers[0].schema, applier: null }; }), request), /migration/);
  assert.throws(() => verifyStorageWorldDiscovery(edit(offers => { offers[1].schema = { ...offers[1].schema, preview: schema }; }), request), /wrong kind/);
  // A declared version selects its own release line, never the newest one.
  assert.throws(() => verifyStorageWorldDiscovery(edit(offers => { offers[0].declared = { product: null, version: '15.4' }; }), request), /declaration does not select/);
  assert.equal(verifyStorageWorldDiscovery(edit(offers => { offers[0].declared = { product: null, version: '15.4' }; offers[0].profile = profile('postgres-15'); offers[0].match = 'declared-version'; }), request).engines[0].profile.id, 'postgres-15');
});

test('the process discovery answer carries its storage part only after it is verified', () => {
  const trusted = { id: 'process-world', version: '1.0.0', implementationDigest: digest('1'), conformanceDigest: digest('2') };
  const processInventory = sealBoundaryInventory({ source: inventory.source, entry: inventory.entry, adapter: trusted, gaps: [],
    candidates: [{ tier: 'process', coordinate: { kind: 'process', channel: 'stdout', name: null }, anchors: postgres.anchors, operations: ['write'], capabilities: ['observe'], completeness: 'exact', openFindings: [] }] });
  return import('@thewrkr/worlds/process-world').then(({ processWorldPlanJsonSchema }) => {
    const mechanisms = { process: 'process-input' };
    const answer = { kind: 'WorldsProcessWorldDiscovery', version: 1, language: 'go', inventory: processInventory, mechanisms, planSchema: processWorldPlanJsonSchema(processInventory, mechanisms) };
    assert.equal(verifyProcessWorldDiscovery({ ...answer, storage: discoveryAnswer() }, { revision, entryPath }, trusted).storage.engines.length, 2);
    assert.throws(() => verifyProcessWorldDiscovery({ ...answer, storage: discoveryAnswer(offers => [{ ...offers[1], basis: 'engine' }]) }, { revision, entryPath }, trusted), /basis/);
    assert.equal(verifyProcessWorldDiscovery(answer, { revision, entryPath }, trusted).storage, undefined);
  });
});

test('a storage world is admitted only from the trusted discovery at the proof revision, on a service or runtime node, and binds no Nerve node it is not', () => {
  const admitted = admitStorageWorldIntent(intent(world), { revision, graph: graph() });
  // Nerve's data-store resources name no engine and no variable, so no cut is bound to them.
  assert.deepEqual([...admitted.get('execute').nerveNodeIds], [[postgres.id, []], [s3.id, []]]);
  assert.ok(admitStorageWorldIntent(intent(world, 'http-service'), { revision, graph: graph() }).has('execute'));
  assert.throws(() => admitStorageWorldIntent(intent(world), { revision: 'f'.repeat(40), graph: graph() }), /another revision/);
  assert.throws(() => admitStorageWorldIntent(intent(world, 'controlled-module-world'), { revision, graph: graph() }), /only to http-service and repository-runtime/);
  assert.throws(() => admitStorageWorldIntent(intent(world, 'value'), { revision, graph: graph() }), /only to http-service and repository-runtime/);
  const forged = sealBoundaryInventory({ source: inventory.source, entry: inventory.entry, adapter: { ...STORAGE_BOUNDARY_ADAPTER, conformanceDigest: digest('1') }, candidates: inventory.candidates.map(({ id: _id, ...candidate }) => candidate), gaps: inventory.gaps });
  assert.throws(() => admitStorageWorldIntent(intent({ ...world, inventory: forged, plan: { ...plan, inventoryDigest: forged.digest } }), { revision, graph: graph() }), /trusted storage discovery/);
  const analysed = sha256 => ({ ...graph(), fileReceipts: [{ path: entryPath, sha256, disposition: 'analyzed' }] });
  assert.throws(() => admitStorageWorldIntent(intent(world), { revision, graph: analysed('0'.repeat(64)) }), /differs from the analysed source/);
  assert.ok(admitStorageWorldIntent(intent(world), { revision, graph: analysed(postgres.anchors[0].sourceDigest.slice(7)) }).has('execute'));
  assert.throws(() => admitStorageWorldIntent(intent({ ...world, plan: { ...plan, inputs: { ...plan.inputs, env: { DATABASE_URL: 'postgres://prod.example.com/app' } } } }), { revision, graph: graph() }), /storage cuts only/);
  assert.throws(() => admitStorageWorldIntent(intent({ ...world, datasets: { [postgres.id]: users } }), { revision, graph: graph() }), /has no dataset/);
  assert.throws(() => admitStorageWorldIntent(intent({ ...world, extra: 1 }), { revision, graph: graph() }), /storage world is invalid/);
});

test('a satisfied storage world is read only from its receipt: the real engine is calibrated, MinIO for AWS S3 simulated, never live', () => {
  const node = intent(world).nodes[0];
  const verdict = verifyStorageWorldResult({ node, adapterEvidence: { storageWorld: storageEvidence() }, nerveNodeIds: new Map(), now: new Date() });
  assert.equal(verdict.status, 'satisfied');
  assert.equal(verdict.admittedDigest, admitStorageWorld(world).digest);
  assert.deepEqual(verdict.cuts.map(cut => [cut.engine, cut.product, cut.basis, cut.fidelity.label, cut.calls, cut.nerveNodeIds]), [['postgres', 'postgres', 'engine', 'calibrated', 4, []], ['s3', 'minio', 'emulator', 'simulated', 2, []]]);
  assert.ok(verdict.cuts.every(cut => cut.fidelity.label !== 'live'));
  assert.deepEqual(verdict.cuts[0].seed, { datasetDigest: assuranceDigest(users), records: 1 });
  assert.deepEqual(verdict.gaps.map(gap => [gap.code, gap.cutId]), [['storage-version-undeclared', postgres.id], ['storage-version-undeclared', s3.id], ['storage-engine-clock-uncut', s3.id]], 'postgres read the world clock; MinIO kept the host\'s');
  const quiet = verifyStorageWorldResult({ node, adapterEvidence: { storageWorld: storageEvidence({ mutate: list => { list[0].runs = [run(0), run(0)]; return list; } }) }, nerveNodeIds: new Map(), now: new Date() });
  assert.equal(quiet.status, 'unsatisfied'); assert.deepEqual(quiet.cuts[0].reasons, ['never-called']);
  assert.throws(() => verifyStorageWorldResult({ node, adapterEvidence: {}, nerveNodeIds: new Map(), now: new Date() }), /evidence has none/);
});

test('tampered storage evidence is refused: a raised basis, another image or another dataset', () => {
  const node = intent(world).nodes[0];
  const verify = storageWorld => verifyStorageWorldResult({ node, adapterEvidence: { storageWorld }, nerveNodeIds: new Map(), now: new Date() });
  assert.throws(() => verify(storageEvidence({ basis: { [s3.id]: 'engine' } })), /basis its engine profile/);
  assert.throws(() => verify(storageEvidence({ basis: { [postgres.id]: 'live' } })), /basis its engine profile/);
  assert.throws(() => verify(storageEvidence({ mutate: list => { list[0].profile = { ...list[0].profile, image: `postgres:18@${digest('0')}` }; return list; } })), /pinned profiles/);
  assert.throws(() => verify(storageEvidence({ mutate: list => { list[0].profile = profile('postgres-17'); return list; } })), /declaration does not select/);
  assert.throws(() => verify(storageEvidence({ mutate: list => { list[0].seed = { datasetDigest: digest('9'), records: 1 }; return list; } })), /another dataset/);
  const other = { ...world, datasets: { ...world.datasets, [postgres.id]: { kind: 'sql-rows', tables: [{ name: 'users', rows: [{ id: 2, email: 'bob@example.test' }] }] } } };
  assert.throws(() => verifyStorageWorldResult({ node: intent(other).nodes[0], adapterEvidence: { storageWorld: storageEvidence() }, nerveNodeIds: new Map(), now: new Date() }), /different admitted world|another dataset/);
  const forged = sealBoundaryInventory({ source: inventory.source, entry: inventory.entry, adapter: { ...STORAGE_BOUNDARY_ADAPTER, implementationDigest: digest('1') }, candidates: inventory.candidates.map(({ id: _id, ...candidate }) => candidate), gaps: inventory.gaps });
  assert.throws(() => verifyStorageWorldResult({ node: intent({ ...world, inventory: forged, plan: { ...plan, inventoryDigest: forged.digest } }).nodes[0], adapterEvidence: { storageWorld: storageEvidence() }, nerveNodeIds: new Map(), now: new Date() }), /trusted storage discovery/);
});

// A composed CLI run: one process world (stdout), with the storage world and optionally a network world.
function composedRun({ network = false } = {}) {
  const adapter = trustedProcessWorldAdapter();
  const processInventory = sealBoundaryInventory({ source: inventory.source, entry: inventory.entry, adapter, gaps: [],
    candidates: [{ tier: 'process', coordinate: { kind: 'process', channel: 'stdout', name: null }, anchors: postgres.anchors, operations: ['write'], capabilities: ['observe'], completeness: 'exact', openFindings: [] }] });
  const mechanisms = { process: 'process-input' };
  const processPlan = { kind: 'WorldsWorldPlan', version: 1, inventoryDigest: processInventory.digest, inputs: { arguments: [], argv: [], env: {}, stdin: null, files: [] },
    cuts: [{ candidateId: processInventory.candidates[0].id, operations: ['write'], capabilities: ['observe'], controlId: null }], controls: null, networkModels: [], clock: null, randomSeed: null };
  const processAdmission = admitProcessWorldPlan(processPlan, processInventory, mechanisms);
  const processReceipt = sealWorldExecutionReceipt({ planDigest: processAdmission.planDigest, inventoryDigest: processInventory.digest, adapter,
    cuts: [{ candidateId: processInventory.candidates[0].id, mechanism: 'process-input', basis: 'live', calibration: null, installed: true, calls: 1, unused: [], unexpected: [], evidenceDigest: null }], escapes: [] }, processAdmission);
  const observation = { exitCode: 0, stdout: 'ok\n', stderr: '', writes: [] };
  const storageWorld = storageEvidence();
  let networkInput, networkWorld;
  if (network) {
    const networkInventory = discoverNetworkBoundaryInventory({ repository: root, revision, entry: { path: entryPath, symbol: null } });
    const rates = networkInventory.candidates.find(candidate => candidate.coordinate.authority === 'api.rates.example.com:443');
    const networkPlan = { kind: 'WorldsWorldPlan', version: 1, inventoryDigest: networkInventory.digest, inputs: { arguments: [], argv: [], env: {}, stdin: null, files: [] },
      cuts: [{ candidateId: rates.id, operations: ['/v1/rates'], capabilities: ['respond'], controlId: 'rates' }], controls: null, networkModels: [{ id: 'rates', kind: 'state-machine', reference: digest('9') }], clock: null, randomSeed: null };
    const networkAdmission = admitNetworkWorldPlan(networkPlan, networkInventory);
    const receipt = sealWorldExecutionReceipt({ planDigest: networkAdmission.planDigest, inventoryDigest: networkAdmission.inventoryDigest, adapter: networkAdmission.adapter,
      cuts: [{ candidateId: rates.id, mechanism: NETWORK_WORLD_MECHANISMS.network, basis: 'synthetic', calibration: null, installed: true, calls: 1, unused: [], unexpected: [], evidenceDigest: digest('e') }], escapes: [] }, networkAdmission);
    networkInput = { inventory: networkInventory, plan: networkPlan };
    networkWorld = { kind: 'WorldsNetworkWorldEvidence', version: 1, admittedDigest: digest('a'), planDigest: networkAdmission.planDigest, inventoryDigest: networkAdmission.inventoryDigest,
      routes: [{ cutId: rates.id, authority: 'api.rates.example.com:443', protocol: 'https', model: 'state-machine', artifactDigest: digest('9') }],
      trust: { kind: 'WorldsNetworkTrustInjection', version: 1, runtime: 'go', mechanisms: ['SSL_CERT_FILE'], systemStores: [], findings: [], digest: digest('d') }, receipt, gatewayLogDigest: digest('c') };
  }
  const admission = admitComposedWorld({ process: { inventory: processInventory, plan: processPlan, mechanisms }, ...(network ? { network: networkInput } : {}), storage: world });
  const output = { exitCode: 0, stdout: 'ok\n', stderr: '', writes: [] };
  const execution = { kind: 'WorldsRepositoryExecutionEvidence', version: 1, source: { repositoryId: 'repo-a', revision }, outputDigest: assuranceDigest(output), determinismRuns: 2,
    processWorld: { kind: 'WorldsProcessWorldEvidence', version: 1, inventory: processInventory, plan: processPlan, mechanisms, receipt: processReceipt, observation, observationDigest: assuranceDigest(observation), control: null },
    storageWorld, ...(network ? { networkWorld } : {}),
    world: composedWorldEvidence({ admission, processReceipt, storageReceipt: storageWorld.receipt, ...(network ? { networkReceipt: networkWorld.receipt } : {}) }) };
  const node = { id: 'execute', driverId: 'repository-runtime', input: { scriptPath: entryPath, world: processPlan, storageWorld: world, ...(network ? { networkWorld: networkInput } : {}) } };
  return { admission, execution, node, output };
}

test('a CLI with a process and a storage world, and with a network world too, is verified as one composed world', () => {
  const storageOnly = composedRun();
  const verdict = verifyComposedWorldResult({ node: storageOnly.node, adapterEvidence: storageOnly.execution, now: new Date() });
  assert.equal(verdict.admissionDigest, storageOnly.admission.digest);
  assert.deepEqual(verdict.receipts.map(receipt => receipt.tier), ['process', 'storage']);
  const all = composedRun({ network: true });
  assert.deepEqual(verifyComposedWorldResult({ node: all.node, adapterEvidence: all.execution, now: new Date() }).receipts.map(receipt => receipt.tier), ['process', 'network', 'storage']);
  // A receipt set that leaves out the storage tier, or a run without its storage evidence, is refused.
  assert.throws(() => verifyComposedWorldResult({ node: storageOnly.node, adapterEvidence: { ...storageOnly.execution, world: { ...storageOnly.execution.world, receipts: storageOnly.execution.world.receipts.slice(0, 1) } }, now: new Date() }), /exactly its tiers/);
  assert.throws(() => verifyComposedWorldResult({ node: storageOnly.node, adapterEvidence: { ...storageOnly.execution, storageWorld: undefined }, now: new Date() }), /storage world it ran/);
  // Asking for a network tier the run did not compose is refused too.
  assert.throws(() => verifyComposedWorldResult({ node: all.node, adapterEvidence: storageOnly.execution, now: new Date() }), /network or storage world it ran/);
});

test('a passed CLI result carries its verified storage world and the composed world with its storage tier', async () => {
  const { execution, node, output } = composedRun();
  const objects = new Map();
  const put = value => { const key = assuranceDigest(value); objects.set(key, structuredClone(value)); return key; };
  const body = { schemaVersion: 1, kind: 'qa-proof-intent', graphDigest: digest('e'), revision, nodes: [{ ...node, role: 'trigger', component: 'repository-cli', fidelity: 'real', code: 'executed', dependsOn: [] },
    { id: 'oracle', role: 'oracle', driverId: 'value', component: 'accepted-requirement', fidelity: 'simulated', code: 'none', dependsOn: [], input: { value: output } },
    { id: 'compare', role: 'assertion', driverId: 'equal', component: 'comparison', fidelity: 'simulated', code: 'none', dependsOn: ['execute', 'oracle'], input: { actual: 'execute', expected: 'oracle' } }] };
  const proofIntent = { ...body, digest: assuranceDigest(body) };
  const request = { schemaVersion: 1, requestId: 'request-1', tenantId: 't', repositoryId: 'repo-a', revision, analysisDigest: digest('a'), obligationIds: [], proofNodeIds: ['compare', 'execute', 'oracle'], proofIntent };
  const adapterEvidenceDigest = put(execution), outputDigest = put(output);
  const nodeDigest = put({ source: { repositoryId: 'repo-a', revision }, nodeId: 'execute', status: 'passed', outputDigest, adapterEvidenceDigest, adapterEvidenceStored: true });
  const plain = (nodeId, driverId, value) => { const key = put(value); return { nodeId, driverId, status: 'passed', durationMs: 1, evidenceDigest: put({ source: { repositoryId: 'repo-a', revision }, nodeId, status: 'passed', outputDigest: key }), outputDigest: key }; };
  const nodes = [{ nodeId: 'execute', driverId: 'repository-runtime', status: 'passed', durationMs: 5, evidenceDigest: nodeDigest, outputDigest }, plain('oracle', 'value', output), plain('compare', 'equal', { actual: output, expected: output })];
  const receipt = { kind: 'WorldsAssuranceExecutionReceipt', version: 1, status: 'passed', startedAt: '2026-10-01T00:00:00.000Z', finishedAt: '2026-10-01T00:00:01.000Z', source: { repositoryId: 'repo-a', revision },
    analysisDigest: request.analysisDigest, proofIntentDigest: proofIntent.digest, obligations: [], nodes };
  const port = new WorldsDaemonExecutionPort({ assuranceProof: async () => ({}), assuranceEvidence: async key => structuredClone(objects.get(key)) });
  const result = await port.verifyResult({ evidenceDigest: put(receipt), status: 'passed', proofNodeIds: ['compare', 'execute', 'oracle'], nodes, startedAt: receipt.startedAt, finishedAt: receipt.finishedAt }, request, AbortSignal.timeout(10_000));
  const executed = result.nodes.find(item => item.nodeId === 'execute');
  assert.equal(result.nodes.find(item => item.nodeId === 'oracle').storageWorld, undefined);
  assert.equal(executed.storageWorld.status, 'satisfied');
  assert.deepEqual(executed.storageWorld.cuts.map(cut => cut.fidelity.label), ['calibrated', 'simulated']);
  assert.deepEqual(executed.composedWorld.receipts.map(item => item.tier), ['process', 'storage']);
  assert.equal(executed.processWorld.kind, 'ResolveVerifiedProcessWorld');
});
