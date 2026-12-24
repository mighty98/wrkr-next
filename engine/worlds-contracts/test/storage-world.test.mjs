import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { assuranceDigest } from "../src/assurance-json.mjs";
import { sealBoundaryInventory } from "../src/boundary-inventory.mjs";
import { sealWorldExecutionReceipt } from "../src/world-receipt.mjs";
import {
  STORAGE_ENGINE_PROFILES, STORAGE_WORLD_MECHANISMS, admitStorageWorld, admitStorageWorldPlan, selectStorageEngineProfile, storageCutOutcomes,
  storageProfileBasis, storageSeedRecords, syntheticCredentialHash, validateDatasetAgainstSchema, validateStorageDataset, validateStorageWorldEvidence,
} from "../src/storage-world.mjs";
import { anchor, fileDigest, adapter } from "./world-fixtures.mjs";
import { assessRedaction } from "../src/evidence.mjs";

const inventory = sealBoundaryInventory({
  source: { repository: "github.com/acme/shop", revision: "0123456789abcdef0123456789abcdef01234567" }, entry: { path: "app/main.py", symbol: null }, adapter,
  candidates: [
    { tier: "storage", coordinate: { kind: "storage", engine: "postgres", dsnEnv: "DATABASE_URL" }, anchors: [anchor("app/db.py", 4)], operations: ["*"], capabilities: ["observe", "seed"], completeness: "exact", openFindings: [] },
    { tier: "storage", coordinate: { kind: "storage", engine: "s3", dsnEnv: "S3_ENDPOINT" }, anchors: [anchor("app/files.py", 9, "b")], operations: ["*"], capabilities: ["observe", "seed"], completeness: "exact", openFindings: [] },
    { tier: "storage", coordinate: { kind: "storage", engine: "redis", dsnEnv: "REDIS_URL" }, anchors: [anchor("app/cache.py", 2, "c")], operations: ["*"], capabilities: ["observe", "seed"], completeness: "open", openFindings: [{ code: "storage-engine-version-unpinned", detail: "Redis 5 has no pinned image." }] },
  ],
  gaps: [],
});
const postgres = inventory.candidates.find((candidate) => candidate.coordinate.engine === "postgres");
const s3 = inventory.candidates.find((candidate) => candidate.coordinate.engine === "s3");
const redis = inventory.candidates.find((candidate) => candidate.coordinate.engine === "redis");
const cut = (candidate, capabilities = ["observe", "seed"]) => ({ candidateId: candidate.id, operations: ["*"], capabilities, controlId: null });
const plan = { kind: "WorldsWorldPlan", version: 1, inventoryDigest: inventory.digest, inputs: { arguments: [], argv: [], env: {}, stdin: null, files: [] }, cuts: [cut(postgres), cut(s3)], controls: null, networkModels: [], clock: null, randomSeed: null };
const users = { kind: "sql-rows", tables: [{ name: "users", rows: [{ id: 1, email: "ada@example.test", active: true, created_at: "2024-01-01T00:00:00Z" }] }] };
const reports = { kind: "objects", buckets: [{ name: "reports", objects: [{ key: "2024/jan.txt", content: "total=3\n", contentType: "text/plain" }] }] };
const world = { inventory, plan, datasets: { [postgres.id]: users, [s3.id]: reports } };
const schema = { kind: "sql", tables: [{ name: "users", columns: [
  { name: "active", type: "boolean", nullable: false, hasDefault: true, generated: false },
  { name: "created_at", type: "timestamp with time zone", nullable: false, hasDefault: false, generated: false },
  { name: "email", type: "character varying", nullable: false, hasDefault: false, generated: false },
  { name: "id", type: "integer", nullable: false, hasDefault: true, generated: false },
  { name: "slug", type: "text", nullable: true, hasDefault: false, generated: true },
] }] };
const profile = (id) => STORAGE_ENGINE_PROFILES.find((item) => item.id === id);
const run = (overrides = {}) => ({ startDigest: fileDigest("1"), finalDigest: fileDigest("2"), commands: 4, commandsDigest: fileDigest("3"), diff: { added: 1, removed: 0, groups: [{ name: "users", added: 1, removed: 0 }] }, ...overrides });
const frozen = { mechanism: "engine-preload-guest", wall: "frozen", instants: ["2030-01-02T03:04:05.000Z"], guestDigest: fileDigest("6"), installed: true };
function engines() {
  return [
    { cutId: postgres.id, engine: "postgres", profile: { ...profile("postgres-16") }, declared: { product: null, version: "16" }, match: "declared-version", binding: { env: ["DATABASE_URL"], hosts: ["db"] },
      schema: { tool: "alembic", applier: "application-image", migrationsDigest: fileDigest("4"), digest: assuranceDigest(schema), definition: schema }, seed: { datasetDigest: assuranceDigest(users), records: 1 }, runs: [run(), run()], observation: "commands", clock: { ...frozen, instants: [...frozen.instants] } },
    { cutId: s3.id, engine: "s3", profile: { ...profile("minio-2026.08") }, declared: null, match: "default", binding: { env: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "S3_ENDPOINT"], hosts: ["s3"] },
      schema: { tool: null, applier: null, migrationsDigest: null, digest: assuranceDigest({ kind: "schemaless" }), definition: { kind: "schemaless" } }, seed: { datasetDigest: assuranceDigest(reports), records: 1 }, runs: [run({ commands: 2 }), run({ commands: 2 })], observation: "commands", clock: null },
  ];
}
function evidence({ mutate = (value) => value, basis = {}, calls = {} } = {}) {
  const admitted = admitStorageWorld(world);
  const list = mutate(engines());
  const receipt = sealWorldExecutionReceipt({ planDigest: admitted.admission.planDigest, inventoryDigest: admitted.admission.inventoryDigest, adapter: admitted.admission.adapter,
    cuts: list.map((entry) => ({ candidateId: entry.cutId, mechanism: "engine-container", basis: basis[entry.cutId] ?? storageProfileBasis(entry.profile, entry.declared?.product ?? null), calibration: null, installed: true, calls: calls[entry.cutId] ?? entry.runs[0].commands, unused: [], unexpected: [], evidenceDigest: assuranceDigest(entry) })), escapes: [] }, admitted.admission);
  return { kind: "WorldsStorageWorldEvidence", version: 1, admittedDigest: admitted.digest, planDigest: admitted.admission.planDigest, inventoryDigest: admitted.admission.inventoryDigest, engines: list, receipt, logDigest: fileDigest("5") };
}

test("a declared version runs the pinned profile of its release line, and an undeclared one the newest", () => {
  assert.equal(selectStorageEngineProfile("postgres", { product: null, version: "15.4" }).profile.id, "postgres-15");
  assert.equal(selectStorageEngineProfile("mysql", { product: null, version: "8" }).profile.id, "mysql-8.4");
  assert.equal(selectStorageEngineProfile("mysql", { product: "mariadb", version: "10.11.6" }).profile.id, "mariadb-10.11");
  assert.deepEqual(selectStorageEngineProfile("redis", null), { profile: profile("redis-8.10"), match: "default" });
  assert.equal(selectStorageEngineProfile("redis", { product: null, version: "5.0" }), null, "an unpinned version has no profile");
  assert.equal(selectStorageEngineProfile("kafka", { product: "redpanda", version: null }).match, "declared-product");
  for (const item of STORAGE_ENGINE_PROFILES) assert.match(item.image, /^[a-z0-9./-]+(?::[A-Za-z0-9._-]+)?@sha256:[a-f0-9]{64}$/u, `${item.id} is pinned by digest`);
});

test("a real engine of the product the repository uses is calibrated; another product's stand-in is an emulator", () => {
  assert.equal(storageProfileBasis(profile("postgres-16")), "engine");
  assert.equal(storageProfileBasis(profile("mariadb-10.11"), "mariadb"), "engine");
  assert.equal(storageProfileBasis(profile("mariadb-10.11")), "emulator", "MariaDB for a repository that declares MySQL is a stand-in");
  assert.equal(storageProfileBasis(profile("minio-2026.08")), "emulator", "MinIO answering for AWS S3 is an emulator");
  assert.equal(storageProfileBasis(profile("minio-2026.08"), "minio"), "engine", "MinIO for a repository that runs MinIO is the engine");
  assert.equal(storageProfileBasis(profile("fake-gcs-server-1.54")), "emulator");
  assert.equal(storageProfileBasis(profile("redpanda-24.3")), "emulator");
});

test("datasets are bounded and shaped for their engine", () => {
  assert.deepEqual(validateStorageDataset("postgres", users), users);
  assert.throws(() => validateStorageDataset("redis", users), /redis-keys dataset/);
  assert.throws(() => validateStorageDataset("postgres", { kind: "sql-rows", tables: [{ name: "users; drop table x", rows: [] }] }), /names are invalid/);
  assert.throws(() => validateStorageDataset("postgres", { kind: "sql-rows", tables: [{ name: "users", rows: [{ "bad col": 1 }] }] }), /name its columns/);
  assert.throws(() => validateStorageDataset("redis", { kind: "redis-keys", keys: [{ key: "a", type: "set", value: ["x", "x"] }] }), /distinct/);
  assert.throws(() => validateStorageDataset("s3", { kind: "objects", buckets: [{ name: "bk1", objects: [{ key: "../x", content: "", contentType: "text/plain" }] }] }), /key is invalid/);
  assert.throws(() => validateStorageDataset("postgres", { kind: "sql-rows", tables: [{ name: "t", rows: Array.from({ length: 201 }, (_, id) => ({ id })) }] }), /at most 200/);
});

test("a dataset is checked against the schema the engine reported after the migrations ran", () => {
  assert.deepEqual(validateDatasetAgainstSchema(users, schema), { records: 1 });
  const row = (values) => ({ kind: "sql-rows", tables: [{ name: "users", rows: [{ email: "a@b.test", created_at: "2024-01-01", ...values }] }] });
  assert.throws(() => validateDatasetAgainstSchema({ kind: "sql-rows", tables: [{ name: "orders", rows: [{ id: 1 }] }] }, schema), /does not have/);
  assert.throws(() => validateDatasetAgainstSchema(row({ nickname: "x" }), schema), /column nickname/);
  assert.throws(() => validateDatasetAgainstSchema({ kind: "sql-rows", tables: [{ name: "users", rows: [{ email: "a@b.test" }] }] }, schema), /omits required column created_at/);
  assert.throws(() => validateDatasetAgainstSchema(row({ id: "one" }), schema), /wrong type/);
  assert.throws(() => validateDatasetAgainstSchema(row({ email: null }), schema), /non-nullable/);
  assert.throws(() => validateDatasetAgainstSchema(row({ slug: "x" }), schema), /generated column/);
  assert.throws(() => validateDatasetAgainstSchema(users, { kind: "schemaless" }), /SQL schema/);
});

test("a storage world carries storage cuts and one dataset per cut only", () => {
  assert.equal(admitStorageWorldPlan(plan, inventory).mechanisms[postgres.id], STORAGE_WORLD_MECHANISMS.storage);
  assert.throws(() => admitStorageWorldPlan({ ...plan, inputs: { ...plan.inputs, env: { DATABASE_URL: "postgres://prod" } } }, inventory), /storage cuts only/);
  assert.throws(() => admitStorageWorldPlan({ ...plan, cuts: [] }, inventory), /at least one storage cut/);
  assert.throws(() => admitStorageWorldPlan({ ...plan, cuts: [cut(redis)] }, inventory), /open boundary/);
  assert.throws(() => admitStorageWorld({ ...world, datasets: { [postgres.id]: users } }), /has no dataset/);
  assert.throws(() => admitStorageWorld({ ...world, datasets: { ...world.datasets, [redis.id]: { kind: "redis-keys", keys: [] } } }), /does not cut/);
  assert.throws(() => admitStorageWorld({ ...world, plan: { ...plan, cuts: [cut(postgres, ["observe"]), cut(s3)] } }), /without the seed capability/);
  assert.throws(() => admitStorageWorld({ ...world, datasets: { ...world.datasets, [postgres.id]: { kind: "sql-rows", tables: [] } } }), /seeds nothing/);
});

test("storage world evidence is re-admitted and read for outcomes: engines are calibrated, emulators simulated, never live", () => {
  const validated = validateStorageWorldEvidence(evidence(), world);
  const outcomes = storageCutOutcomes(validated, "2026-10-01T00:00:00Z");
  const byEngine = Object.fromEntries(outcomes.cuts.map((item) => [item.engine, item]));
  assert.deepEqual(byEngine.postgres.fidelity, { boundary: "seeded", label: "calibrated" });
  assert.deepEqual(byEngine.s3.fidelity, { boundary: "simulated", label: "simulated" });
  assert.equal(byEngine.postgres.satisfied, true);
  assert.deepEqual(byEngine.postgres.diff.groups, [{ name: "users", added: 1, removed: 0 }]);
  assert.deepEqual(byEngine.postgres.clock, frozen, "postgres answered DEFAULT now() with the world's instant");
  assert.equal(byEngine.s3.clock, null);
  assert.deepEqual(outcomes.gaps.map((gap) => [gap.code, gap.cutId]), [["storage-version-undeclared", s3.id], ["storage-engine-clock-uncut", s3.id]]);
  assert.match(outcomes.gaps[1].detail, /cannot cut this engine's clock/);
});

test("an engine clock is cut only for the engines it was run with, at ISO instants, and a guest that did not load is a gap", () => {
  const withClock = (clock, index = 0) => evidence({ mutate: (list) => { list[index].clock = clock; return list; } });
  assert.throws(() => validateStorageWorldEvidence(withClock(frozen, 1), world), /not admitted for minio/);
  assert.throws(() => validateStorageWorldEvidence(withClock({ ...frozen, wall: "stepped" }), world), /frozen/);
  assert.throws(() => validateStorageWorldEvidence(withClock({ ...frozen, instants: ["tomorrow"] }), world), /ISO instants/);
  assert.throws(() => validateStorageWorldEvidence(withClock({ ...frozen, instants: [] }), world), /1 to 64/);
  assert.throws(() => validateStorageWorldEvidence(withClock({ ...frozen, mechanism: "libfaketime" }), world), /not admitted/);
  const unloaded = storageCutOutcomes(validateStorageWorldEvidence(withClock({ ...frozen, installed: false }), world), 0);
  assert.match(unloaded.gaps.find((gap) => gap.cutId === postgres.id && gap.code === "storage-engine-clock-uncut").detail, /did not load into postgres/);
  const hostClock = storageCutOutcomes(validateStorageWorldEvidence(withClock(null), world), 0);
  assert.match(hostClock.gaps.find((gap) => gap.cutId === postgres.id).detail, /no wall clock cut/);
  assert.throws(() => validateStorageWorldEvidence(evidence({ mutate: (list) => { delete list[0].clock; return list; } }), world), /missing or unknown fields/);
});

test("storage evidence cannot raise its basis, swap its image, its dataset or its schema, or skip the reset", () => {
  assert.throws(() => validateStorageWorldEvidence(evidence({ basis: { [s3.id]: "engine" } }), world), /basis its engine profile/);
  assert.throws(() => validateStorageWorldEvidence(evidence({ basis: { [postgres.id]: "live" } }), world), /basis its engine profile/);
  assert.throws(() => validateStorageWorldEvidence(evidence({ mutate: (list) => { list[0].profile = { ...list[0].profile, image: "postgres:16@sha256:" + "0".repeat(64) }; return list; } }), world), /pinned profiles/);
  assert.throws(() => validateStorageWorldEvidence(evidence({ mutate: (list) => { list[0].profile = { ...profile("postgres-17") }; return list; } }), world), /declaration does not select/);
  assert.throws(() => validateStorageWorldEvidence(evidence({ mutate: (list) => { list[0].seed = { datasetDigest: fileDigest("9"), records: 1 }; return list; } }), world), /another dataset/);
  const narrow = { kind: "sql", tables: [{ name: "users", columns: [{ name: "id", type: "integer", nullable: false, hasDefault: true, generated: false }] }] };
  assert.throws(() => validateStorageWorldEvidence(evidence({ mutate: (list) => { list[0].schema = { ...list[0].schema, digest: assuranceDigest(narrow), definition: narrow }; return list; } }), world), /which the table does not have/);
  assert.throws(() => validateStorageWorldEvidence(evidence({ mutate: (list) => { list[0].runs[1] = run({ startDigest: fileDigest("8") }); return list; } }), world), /same seeded state/);
  assert.throws(() => validateStorageWorldEvidence(evidence({ mutate: (list) => { list[0].binding = { env: ["PGHOST"], hosts: ["db"] }; return list; } }), world), /bound through DATABASE_URL/);
  assert.throws(() => validateStorageWorldEvidence(evidence({ calls: { [postgres.id]: 9 } }), world), /calls its runs do not show/);
  const plain = evidence();
  assert.throws(() => validateStorageWorldEvidence({ ...plain, receipt: { ...plain.receipt, cuts: plain.receipt.cuts.map((item) => ({ ...item, evidenceDigest: fileDigest("7") })) } }, world), /digest/);
});

test("an engine that never served a command is not satisfied", () => {
  const quiet = evidence({ mutate: (list) => { list[0].runs = [run({ commands: 0 }), run({ commands: 0 })]; return list; } });
  const outcomes = storageCutOutcomes(validateStorageWorldEvidence(quiet, world), 0);
  assert.deepEqual(outcomes.cuts.find((item) => item.engine === "postgres").reasons, ["never-called"]);
});

test("the storage world contract is exported by @thewrkr/worlds", async () => {
  const root = JSON.parse(readFileSync(fileURLToPath(new URL("../../worlds/package.json", import.meta.url)), "utf8"));
  assert.deepEqual(root.exports["./storage-world"], { types: "./src/storage-world.d.mts", default: "./src/storage-world.mjs" });
  assert.equal(await import("@thewrkr/worlds-contracts/storage-world"), await import("../src/storage-world.mjs"));
});

test("a hashed-credential column of a seeded record may hold a well-formed one-way hash, and nothing else", () => {
  const bcrypt = `$2b$12$${"R9h/cIPz0gi.URNNX3kh2OPST9/PgBkqquzi.Ss7KIUgO2t0jWMUW"}`;
  for (const column of ["password_hash", "passwordHash", "password_digest", "encrypted_password", "hashed_password", "reset_token_hash", "pin_hash"]) assert.equal(syntheticCredentialHash(column, bcrypt), true, column);
  assert.equal(syntheticCredentialHash("password_hash", `pbkdf2_sha256$600000$c2FsdA$${"A".repeat(43)}=`), true, "Django PBKDF2");
  assert.equal(syntheticCredentialHash("password_hash", `$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$${"B".repeat(43)}`), true, "argon2id");
  assert.equal(syntheticCredentialHash("password_hash", `scrypt:32768:8:1$salt$${"ab".repeat(32)}`), true, "Werkzeug scrypt");
  assert.equal(syntheticCredentialHash("password_hash", `$6$rounds=5000$saltsalt$${"C".repeat(86)}`), true, "SHA-crypt");
  for (const value of ["hunter2", "correct horse battery staple", "sk_live_51H8xQ", "ghp_" + "a".repeat(36), "a".repeat(64), "$2b$12$short", 42, null]) assert.equal(syntheticCredentialHash("password_hash", value), false, String(value));
  for (const column of ["password", "api_key", "token", "secret", "notes", "hash"]) assert.equal(syntheticCredentialHash(column, bcrypt), false, column);
  const row = { password_hash: bcrypt }, doc = { token_digest: bcrypt };
  const seeds = storageSeedRecords({ storageWorld: { datasets: { a: { kind: "sql-rows", tables: [{ name: "users", rows: [row] }] }, b: { kind: "documents", database: "app", collections: [{ name: "sessions", documents: [doc] }] } } }, body: { password_hash: bcrypt } });
  assert.deepEqual([seeds.has(row), seeds.has(doc), seeds.size], [true, true, 2]);
  const seed = (fields) => ({ kind: "sql-rows", tables: [{ name: "users", rows: [{ email: "ada@example.test", ...fields }] }] });
  assert.equal(assessRedaction(seed({ password_hash: bcrypt })), "passed", "a synthetic hash in a seed is not sensitive");
  assert.equal(assessRedaction(seed({ password_hash: "hunter2" })), "quarantined");
  assert.equal(assessRedaction(seed({ password: bcrypt })), "quarantined");
  assert.equal(assessRedaction({ password_hash: bcrypt }), "quarantined", "outside a seed the key heuristic still applies");
});
