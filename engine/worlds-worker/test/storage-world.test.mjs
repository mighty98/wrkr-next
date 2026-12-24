import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { validateStorageSchema } from '@thewrkr/worlds-contracts/storage-world';
import { discoverStorageBoundaryCandidates } from '@thewrkr/worlds-intake/storage/storage-boundary-discovery';
import { admitStorageWorldForSource, recoverStorageWorlds, stateDiff, stateSampleDiff, storageAlias, storageBindingEnvironment, storageWorldDiscovery } from '@thewrkr/worlds-worker/storage/storage-world';
import { datasetFromDump, migrationSql, sqlLiteral, sqlSeedStatements, storageEngineDriver } from '@thewrkr/worlds-worker/storage/storage-engines';
import { STORAGE_ENGINE_PROFILES } from '@thewrkr/worlds-contracts/storage-world';
import { assuranceDigest } from '@thewrkr/worlds-contracts/assurance-json';

const profile = id => STORAGE_ENGINE_PROFILES.find(item => item.id === id);
function repository(files) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-storage-world-'));
  for (const [file, content] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true }); fs.writeFileSync(path.join(directory, file), content); }
  const git = (...args) => execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'fixture');
  return { repository: directory, revision: git('rev-parse', 'HEAD'), repositoryId: 'fixture' };
}
const shop = {
  'main.go': 'package main\n\nimport (\n\t"os"\n\t_ "github.com/lib/pq"\n)\n\nvar url = os.Getenv("DATABASE_URL")\nvar objects = os.Getenv("S3_ENDPOINT")\n',
  'go.mod': 'module shop\n\nrequire github.com/lib/pq v1.10.9\n',
  'cmd/migrate/main.go': 'package main\n\nimport "os"\n\nvar a = 1\n\nvar b = 2\n\nvar url = os.Getenv("DATABASE_URL")\n',
  'migrations/0001_orders.up.sql': 'CREATE TABLE orders (id SERIAL PRIMARY KEY, sku TEXT NOT NULL);\n',
  'docker-compose.yml': 'services:\n  db:\n    image: postgres:16\n  app:\n    environment:\n      DATABASE_URL: postgres://shop:secret@db:5432/shop?sslmode=disable\n',
};
const plan = (discovery, cuts) => ({ kind: 'WorldsWorldPlan', version: 1, inventoryDigest: discovery.inventory.digest, inputs: { arguments: [], argv: [], env: {}, stdin: null, files: [] }, cuts, controls: null, networkModels: [], clock: null, randomSeed: null });

test('discovery offers the pinned engine, binding and schema preview for every exact store, and nothing it cannot run', () => {
  const source = repository(shop);
  const discovery = storageWorldDiscovery({ source, entryPath: 'main.go' });
  assert.equal(discovery.kind, 'WorldsStorageWorldDiscovery');
  assert.deepEqual(discovery.mechanisms, { storage: 'engine-container' });
  const byEngine = Object.fromEntries(discovery.engines.map(offer => [offer.engine, offer]));
  assert.equal(byEngine.postgres.profile.id, 'postgres-16');
  assert.equal(byEngine.postgres.match, 'declared-version');
  assert.equal(byEngine.postgres.basis, 'engine');
  assert.deepEqual(byEngine.postgres.binding, { env: ['DATABASE_URL'], hosts: ['db', storageAlias('postgres', byEngine.postgres.candidateId)].sort() });
  assert.deepEqual(byEngine.postgres.schema, { tool: 'golang-migrate', applier: 'engine-client', files: 1, preview: { kind: 'sql', tables: [{ name: 'orders', columns: [{ name: 'id', type: 'serial', nullable: false, hasDefault: true, generated: false }, { name: 'sku', type: 'text', nullable: false, hasDefault: false, generated: false }] }] } });
  // S3 behind an endpoint variable runs on MinIO, which stands in for AWS S3, and binds the SDK's credentials too.
  assert.equal(byEngine.s3.basis, 'emulator');
  assert.deepEqual(byEngine.s3.binding.env, ['AWS_ACCESS_KEY_ID', 'AWS_DEFAULT_REGION', 'AWS_REGION', 'AWS_SECRET_ACCESS_KEY', 'S3_ENDPOINT']);
});

test('a storage world is admitted only for candidates the pinned source reproduces, and binds them by role', () => {
  const source = repository(shop);
  const discovery = storageWorldDiscovery({ source, entryPath: 'main.go' });
  const postgres = discovery.engines.find(offer => offer.engine === 'postgres');
  const storageWorld = { inventory: discovery.inventory, plan: plan(discovery, [{ candidateId: postgres.candidateId, operations: ['*'], capabilities: ['observe', 'seed'], controlId: null }]), datasets: { [postgres.candidateId]: { kind: 'sql-rows', tables: [{ name: 'orders', rows: [{ sku: 'A-1' }] }] } } };
  const repositoryIntake = { discoverStorageBoundaryCandidates };
  const admitted = admitStorageWorldForSource({ source, storageWorld, repositoryIntake });
  assert.equal(admitted.engines[0].profile.id, 'postgres-16');
  // The DSN keeps the committed example's scheme, database and query, and points at the engine by the name the repository uses for it.
  assert.deepEqual(storageBindingEnvironment(admitted), { DATABASE_URL: 'postgres://worlds:worlds-synthetic@db:5432/shop?sslmode=disable' });
  assert.throws(() => admitStorageWorldForSource({ source: { ...source, revision: 'f'.repeat(40) }, storageWorld, repositoryIntake }), /different revision/);
  assert.throws(() => admitStorageWorldForSource({ source, storageWorld: { ...storageWorld, inventory: { ...discovery.inventory } , extra: 1 }, repositoryIntake }), /inventory, plan, datasets/);
  const moved = repository({ ...shop, 'main.go': `// moved\n${shop['main.go']}` });
  assert.throws(() => admitStorageWorldForSource({ source: { ...moved, revision: moved.revision }, storageWorld: { ...storageWorld }, repositoryIntake }), /different revision/);
  assert.throws(() => admitStorageWorldForSource({ source, storageWorld, repositoryIntake: { discoverStorageBoundaryCandidates: () => ({ candidates: [], gaps: [], facts: {} }) } }), /not reproduced by discovery/);
});

test('seed values reach an engine only as quoted literals into the columns the engine reported', () => {
  const schema = validateStorageSchema({ kind: 'sql', tables: [{ name: 'notes', columns: [
    { name: 'at', type: 'datetime', nullable: true, hasDefault: false, generated: false }, { name: 'body', type: 'text', nullable: true, hasDefault: false, generated: false },
    { name: 'done', type: 'boolean', nullable: true, hasDefault: false, generated: false }, { name: 'id', type: 'integer', nullable: false, hasDefault: true, generated: false },
    { name: 'meta', type: 'jsonb', nullable: true, hasDefault: false, generated: false },
  ] }] });
  const dataset = { kind: 'sql-rows', tables: [{ name: 'notes', rows: [{ id: 1, body: "it's'); DROP TABLE notes; --", done: true, meta: { a: "b'c" } }] }] };
  assert.deepEqual(sqlSeedStatements(dataset, schema, 'postgres'), [`INSERT INTO "notes" ("id", "body", "done", "meta") VALUES (1, 'it''s''); DROP TABLE notes; --', TRUE, '{"a":"b''c"}');`]);
  assert.deepEqual(sqlSeedStatements(dataset, schema, 'mysql'), ["INSERT INTO `notes` (`id`, `body`, `done`, `meta`) VALUES (1, 'it''s''); DROP TABLE notes; --', TRUE, '{\"a\":\"b''c\"}');"]);
  assert.equal(sqlLiteral(true, 'boolean', 'sqlite'), '1');
  assert.equal(sqlLiteral('2024-01-01T10:00:00Z', 'datetime', 'mysql'), "'2024-01-01 10:00:00'");
  assert.throws(() => sqlSeedStatements({ kind: 'sql-rows', tables: [{ name: 'ghosts', rows: [{ id: 1 }] }] }, schema, 'postgres'), /no table ghosts/);
  assert.throws(() => sqlSeedStatements({ kind: 'sql-rows', tables: [{ name: 'notes', rows: [{ 'id"; --': 1 }] }] }, schema, 'postgres'), /no column/);
});

test('the captured seeded dump replays as the full dataset: migration-inserted rows kept, generated-always columns left to the engine', () => {
  // A seeded postgres dump holds rows the repository's own migration INSERTed (ids 1-2, 'member') plus a model-seeded
  // row (id 4), and a generated-always column the engine owns ('search'). The between-case reset reseeds from this
  // dataset through the client, so it must carry every row: including the migration rows and the explicit serial id,
  // but must NOT re-insert the generated column, or the engine refuses it. (The missing migration rows were why a
  // postgres world could not return to its seeded state between cases: it reseeded only the model dataset.)
  const dump = new Map([['accounts', [
    '{"id":1,"name":"Acme","plan":"pro","role":"member","search":"acme"}',
    '{"id":2,"name":"Globex","plan":"free","role":"member","search":"globex"}',
    '{"id":4,"name":"Seed","plan":"scale","role":"member","search":"seed"}',
  ]]]);
  const schema = validateStorageSchema({ kind: 'sql', tables: [{ name: 'accounts', columns: [
    { name: 'id', type: 'integer', nullable: false, hasDefault: true, generated: false }, { name: 'name', type: 'text', nullable: false, hasDefault: false, generated: false },
    { name: 'plan', type: 'text', nullable: false, hasDefault: false, generated: false }, { name: 'role', type: 'text', nullable: false, hasDefault: false, generated: false },
    { name: 'search', type: 'tsvector', nullable: true, hasDefault: false, generated: true },
  ] }] });
  const dataset = datasetFromDump(dump, schema);
  assert.deepEqual(dataset, { tables: [{ name: 'accounts', rows: [
    { id: 1, name: 'Acme', plan: 'pro', role: 'member' }, { id: 2, name: 'Globex', plan: 'free', role: 'member' }, { id: 4, name: 'Seed', plan: 'scale', role: 'member' },
  ] }] });
  // The reseed keeps the explicit serial id, so the client reproduces the exact rows the migration + seed left behind.
  assert.deepEqual(sqlSeedStatements(dataset, schema, 'postgres'), [
    `INSERT INTO "accounts" ("id", "name", "plan", "role") VALUES (1, 'Acme', 'pro', 'member');`,
    `INSERT INTO "accounts" ("id", "name", "plan", "role") VALUES (2, 'Globex', 'free', 'member');`,
    `INSERT INTO "accounts" ("id", "name", "plan", "role") VALUES (4, 'Seed', 'scale', 'member');`,
  ]);
  // A schemaless engine has no relational schema, so it keeps its own native dataset (datasetFromDump is never called).
  assert.deepEqual(datasetFromDump(new Map(), { tables: [] }), { tables: [] });
});

test('migration SQL keeps only each file\'s up section, in the tool\'s order', () => {
  assert.equal(migrationSql('goose', [{ text: '-- +goose Up\n-- +goose StatementBegin\nCREATE TABLE a (id int);\n-- +goose StatementEnd\n-- +goose Down\nDROP TABLE a;\n' }]).trim(), 'CREATE TABLE a (id int);');
  assert.equal(migrationSql('dbmate', [{ text: '-- migrate:up\nCREATE TABLE b (id int);\n-- migrate:down\nDROP TABLE b;\n' }]).trim(), 'CREATE TABLE b (id int);');
  assert.equal(migrationSql('golang-migrate', [{ text: 'CREATE TABLE c (id int);' }, { text: 'CREATE TABLE d (id int);' }]), 'CREATE TABLE c (id int);\n;\nCREATE TABLE d (id int);');
});

test('each engine counts only the commands the program sent, never the ones Worlds sent', () => {
  const postgres = storageEngineDriver(profile('postgres-16'));
  assert.deepEqual(postgres.commands([
    '2026-10-01 10:00:00.123 UTC [77] app=worlds LOG:  statement: SELECT pg_temp.worlds_dump();',
    '2026-10-01 10:00:01.123 UTC [78] app= LOG:  execute <unnamed>: SELECT id FROM orders WHERE sku = $1',
    '2026-10-01 10:00:01.124 UTC [78] app=psql LOG:  statement: INSERT INTO orders (sku) VALUES (\'B\')',
    '2026-10-01 10:00:01.125 UTC [78] app= DETAIL:  parameters: $1 = \'A-1\'',
  ].join('\n')), ['execute: SELECT id FROM orders WHERE sku = $1', "statement: INSERT INTO orders (sku) VALUES ('B')"]);
  const mysql = storageEngineDriver(profile('mysql-8.4'));
  assert.deepEqual(mysql.commands([
    '2026-10-01T10:00:00.000000Z\t   11 Connect\troot@localhost on app using Socket', '2026-10-01T10:00:00.000001Z\t   11 Query\tSELECT 1',
    '2026-10-01T10:00:01.000000Z\t   12 Connect\tworlds@172.18.0.3 on app using TCP/IP', '2026-10-01T10:00:01.000001Z\t   12 Query\tINSERT INTO items (name) VALUES (\'a\')', '2026-10-01T10:00:01.000002Z\t   12 Quit\t',
  ].join('\n')), ["Query: INSERT INTO items (name) VALUES ('a')"]);
  const redis = storageEngineDriver(profile('redis-7.4'));
  assert.deepEqual(redis.commands(['OK', '1790000000.1 [0 127.0.0.1:40000] "EVAL" "..."', '1790000000.2 [0 lua] "SET" "a" "b"', '1790000000.3 [0 172.18.0.4:51000] "GET" "session:1"'].join('\n')), ['"GET" "session:1"']);
  const minio = storageEngineDriver(profile('minio-2026.08'));
  assert.deepEqual(minio.commands(['{"api":"s3.ListBuckets","remotehost":"127.0.0.1","path":"/"}', '{"api":"s3.PutObject","remotehost":"172.18.0.4","path":"/reports/a.txt"}'].join('\n')), ['s3.PutObject /reports/a.txt']);
});

test('a state diff counts the records each group gained and lost', () => {
  const before = new Map([['orders', ['{"id":1}', '{"id":2}']], ['users', ['{"id":1}']]]);
  const after = new Map([['orders', ['{"id":1}', '{"id":3}', '{"id":4}']], ['users', ['{"id":1}']]]);
  // The run-receipt diff is counts only (exact-keyed name/added/removed), so the storage-world evidence validator accepts it.
  assert.deepEqual(stateDiff(before, after), { added: 2, removed: 1, groups: [{ name: 'orders', added: 2, removed: 1 }] });
  assert.deepEqual(stateDiff(after, after), { added: 0, removed: 0, groups: [] });
  // The service-batch outcome carries the row values (sample) + a content digest so the oracle can mine internal-state relations.
  assert.deepEqual(stateSampleDiff(before, after), [{ name: 'orders', added: 2, removed: 1, digest: assuranceDigest([['{"id":3}', '{"id":4}'], ['{"id":2}']]), sample: ['{"id":3}', '{"id":4}'] }]);
  assert.deepEqual(stateSampleDiff(after, after), []);
});

test('engines, volumes and networks of a storage world whose owner died are removed at start, and a live owner keeps its world', async () => {
  const resources = { container: { c1: 101, c2: 202 }, volume: { v1: 101 }, network: { n1: 202 } };
  const calls = [];
  const backend = { run: async args => {
    calls.push(args.join(' '));
    if (args.includes('-q')) { const kind = args[0] === 'ps' ? 'container' : args[0]; return Object.keys(resources[kind]).join('\n'); }
    const id = args.at(-1), kind = args[0] === 'inspect' ? 'container' : args[0];
    if (args.includes('inspect')) return String(resources[kind][id]);
    return '';
  } };
  const removed = await recoverStorageWorlds({ backend, alive: pid => pid === 202 });
  assert.deepEqual(removed, [{ kind: 'container', id: 'c1' }, { kind: 'volume', id: 'v1' }]);
  assert.ok(calls.includes('rm -f c1') && calls.includes('volume rm -f v1') && !calls.includes('rm -f c2') && !calls.some(call => call.startsWith('network rm')));
});

test('runs agree on the commands a program sent, not on how often a connection pool repeated them', async () => {
  const { commandSetDigest } = await import('@thewrkr/worlds-worker/storage/storage-world');
  assert.equal(commandSetDigest(['SET a', 'SELECT 1', 'SET a']), commandSetDigest(['SELECT 1', 'SET a']));
  assert.notEqual(commandSetDigest(['SELECT 1']), commandSetDigest(['SELECT 1', 'DELETE FROM items']));
});
