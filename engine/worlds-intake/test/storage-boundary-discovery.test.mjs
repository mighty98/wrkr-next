import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateBoundaryInventory } from '@thewrkr/worlds-contracts/boundary-inventory';
import { discoverStorageBoundaryCandidates, discoverStorageBoundaryInventory, STORAGE_BOUNDARY_ADAPTER } from '../src/storage/storage-boundary-discovery.mjs';
import { projectStorageDiscovery } from './storage-discovery-projection.mjs';

const vectorsBytes = await readFile(fileURLToPath(new URL('../src/storage/storage-boundary-discovery.vectors.json', import.meta.url)));
const vectors = JSON.parse(vectorsBytes);
const sha = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const root = await mkdtemp(join(tmpdir(), 'pw-storage-discovery-'));
test.after(() => rm(root, { recursive: true, force: true }));

async function repository(name, files) {
  const directory = join(root, name);
  for (const [path, content] of Object.entries(files)) { await mkdir(dirname(join(directory, path)), { recursive: true }); await writeFile(join(directory, path), content); }
  const git = (...args) => execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'fixture');
  return { directory, revision: git('rev-parse', 'HEAD') };
}

test('the adapter identity pins this implementation, the engine profiles and these golden vectors', () => {
  assert.equal(STORAGE_BOUNDARY_ADAPTER.conformanceDigest, sha(vectorsBytes));
  assert.match(STORAGE_BOUNDARY_ADAPTER.implementationDigest, /^sha256:[a-f0-9]{64}$/);
  assert.equal(STORAGE_BOUNDARY_ADAPTER.id, 'storage-discovery');
});

for (const vector of vectors.vectors) test(`golden storage inventory: ${vector.name}`, async () => {
  const { directory, revision } = await repository(vector.name, vector.files);
  const discovered = discoverStorageBoundaryCandidates({ repository: directory, revision });
  assert.deepEqual(projectStorageDiscovery(discovered), vector.expected);
  for (const candidate of discovered.candidates) {
    assert.deepEqual(candidate.capabilities, ['observe', 'seed']);
    assert.deepEqual(candidate.operations, ['*']);
    for (const anchor of candidate.anchors) assert.equal(anchor.sourceDigest, sha(Buffer.from(vector.files[anchor.path])));
  }
  const inventory = discoverStorageBoundaryInventory({ repository: directory, revision, repositoryName: `fixtures/${vector.name}`, entry: { path: Object.keys(vector.files)[1], symbol: null } });
  assert.equal(validateBoundaryInventory(inventory).digest, inventory.digest);
  assert.deepEqual(inventory.adapter, STORAGE_BOUNDARY_ADAPTER);
  assert.ok(inventory.candidates.every(candidate => candidate.tier === 'storage'));
});

test('a variable read every language spells the same way is one candidate', async () => {
  const files = {
    'go.mod': 'module x\n\nrequire github.com/jackc/pgx/v5 v5.5.0\n',
    'a.go': 'package a\nvar u = os.Getenv("DATABASE_URL")\n',
    'b.ts': 'export const u = process.env.DATABASE_URL;\nconst v = process.env["DATABASE_URL"];\n',
    'c.rb': 'U = ENV.fetch("DATABASE_URL")\n',
    'd.rs': 'let u = std::env::var("DATABASE_URL");\n',
    'e.cs': 'var u = Environment.GetEnvironmentVariable("DATABASE_URL");\n',
    'f.php': '<?php $u = getenv("DATABASE_URL");\n',
    'g.java': 'String u = System.getenv("DATABASE_URL");\n',
  };
  const { directory, revision } = await repository('spellings', files);
  const { candidates } = discoverStorageBoundaryCandidates({ repository: directory, revision });
  assert.equal(candidates.length, 1);
  assert.deepEqual(candidates[0].coordinate, { kind: 'storage', engine: 'postgres', dsnEnv: 'DATABASE_URL' });
  assert.deepEqual(candidates[0].anchors.map(anchor => `${anchor.path}:${anchor.startLine}`), ['a.go:2', 'b.ts:1', 'b.ts:2', 'c.rb:1', 'd.rs:1', 'e.cs:1', 'f.php:1', 'g.java:1']);
});

test('companion variables bind one store, and a store with only credentials has no address to bind', async () => {
  const { directory, revision } = await repository('companions', {
    'app.py': 'import os\nhost = os.environ["POSTGRES_HOST"]\nuser = os.environ["POSTGRES_USER"]\npw = os.environ["POSTGRES_PASSWORD"]\ndb = os.environ["POSTGRES_DB"]\nmq = os.environ["RABBITMQ_PASSWORD"]\n',
  });
  const { candidates, gaps, facts } = discoverStorageBoundaryCandidates({ repository: directory, revision });
  assert.deepEqual(candidates.map(candidate => candidate.coordinate.dsnEnv), ['POSTGRES_HOST']);
  assert.deepEqual(facts['postgres POSTGRES_HOST'].roles, [{ env: 'POSTGRES_DB', role: 'database' }, { env: 'POSTGRES_HOST', role: 'host' }, { env: 'POSTGRES_PASSWORD', role: 'password' }, { env: 'POSTGRES_USER', role: 'user' }]);
  assert.deepEqual(gaps.map(gap => gap.code), ['storage-binding-incomplete']);
});

test('a declared product with no pinned engine leaves its store open', async () => {
  const { directory, revision } = await repository('postgis', {
    'app.js': 'const url = process.env.DATABASE_URL;\n', 'package.json': '{ "dependencies": { "pg": "8" } }\n',
    'docker-compose.yml': 'services:\n  db:\n    image: postgis/postgis:16-3.4\n',
  });
  const { candidates } = discoverStorageBoundaryCandidates({ repository: directory, revision });
  assert.equal(candidates[0].completeness, 'open');
  assert.deepEqual(candidates[0].openFindings.map(finding => finding.code), ['storage-engine-unpinned']);
});

test('discovery refuses unpinned or escaping input', async () => {
  assert.throws(() => discoverStorageBoundaryCandidates({ repository: root, revision: 'main' }), /exact revision/);
  assert.throws(() => discoverStorageBoundaryCandidates({ repository: root, revision: 'a'.repeat(40), roots: ['../x'] }), /repository-relative/);
});

test('a schema preview reads the DDL of every migration format it knows, and decides nothing', async () => {
  const { previewStorageSchema, previewPrismaSchema } = await import('../src/storage/storage-schema-preview.mjs');
  const files = {
    'V1.sql': 'CREATE TABLE IF NOT EXISTS "public"."accounts" (\n  id BIGSERIAL PRIMARY KEY,\n  email VARCHAR(255) NOT NULL UNIQUE,\n  balance NUMERIC(12, 2) DEFAULT 0,\n  slug TEXT GENERATED ALWAYS AS (lower(email)) STORED,\n  CONSTRAINT positive CHECK (balance >= 0)\n);\nCREATE TABLE flyway_schema_history (installed_rank INT NOT NULL);\n',
    'V2.sql': 'ALTER TABLE accounts ADD COLUMN nickname text, DROP COLUMN balance;\n-- CREATE TABLE ghosts (id int);\n',
  };
  const read = path => ({ text: files[path] });
  assert.deepEqual(previewStorageSchema({ tool: 'flyway', files: ['V1.sql', 'V2.sql'] }, read), { kind: 'sql', tables: [{ name: 'accounts', columns: [
    { name: 'email', type: 'varchar(255)', nullable: false, hasDefault: false, generated: false },
    { name: 'id', type: 'bigserial', nullable: false, hasDefault: true, generated: false },
    { name: 'nickname', type: 'text', nullable: true, hasDefault: false, generated: false },
    { name: 'slug', type: 'text', nullable: true, hasDefault: false, generated: true },
  ] }] });
  const prisma = 'model User {\n  id    Int     @id @default(autoincrement())\n  email String  @unique\n  name  String?\n  posts Post[]\n}\nmodel Post {\n  id     Int  @id @default(autoincrement())\n  author User @relation(fields: [authorId], references: [id])\n  authorId Int\n  @@map("posts")\n}\n';
  assert.deepEqual(previewPrismaSchema(prisma).tables.map(table => [table.name, table.columns.map(column => column.name)]), [['User', ['email', 'id', 'name']], ['posts', ['authorId', 'id']]]);
  assert.equal(previewStorageSchema({ tool: 'liquibase', files: [] }, read), null, 'a format the preview cannot read gives no preview');
});
