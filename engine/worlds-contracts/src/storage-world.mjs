import { assuranceDigest, canonicalAssuranceJson } from "./assurance-json.mjs";
import { STORAGE_ENGINES, validateBoundaryInventory } from "./boundary-inventory.mjs";
import { admitWorldPlan } from "./world-plan.mjs";
import { validateWorldExecutionReceipt } from "./world-receipt.mjs";
import { cutFidelity } from "./world-fidelity.mjs";

/**
 * The storage tier of a controlled world, as every consumer reads it.
 *
 * A storage world installs storage cuts only, through one mechanism: an owned
 * engine container of a pinned image, bound to the program through the
 * environment variables discovery proved it reads (and, on the world's private
 * network, the host names its source declares). The engine's schema comes from
 * the repository's own migrations, and its data from a synthetic dataset a model
 * proposed and deterministic code checked against the real schema the engine
 * reports after the migrations ran.
 *
 * A pinned engine of the product the repository declares (or, with nothing
 * declared, the product the engine names) runs the provider's own software, so
 * its receipt basis is `engine` and it reads `calibrated`; it never reads
 * `live`, because its data, configuration and account are not the customer's.
 * An engine that only speaks another product's protocol (MinIO for AWS S3, the
 * fake GCS server for Google Cloud Storage, Redpanda for Kafka) is an
 * `emulator` and reads `simulated`. Nothing in a plan or receipt can choose
 * otherwise.
 */
export const STORAGE_WORLD_MECHANISMS = Object.freeze({ storage: "engine-container" });
/**
 * The engine-side clock cut: an engine whose server reads the wall clock
 * through its C library (postgres `now()`, MySQL `NOW()`, MongoDB `$$NOW` and
 * ObjectId times, Redis `TIME` and expiry) takes the process control guest as
 * a preload, and the guest answers every wall read with the world's instant:
 * frozen at the world clock's start and moved to each request's instant in a
 * service world. Only the products listed here were run with it end to end;
 * every other engine (and every world without a wall clock cut) keeps the
 * host's clock, which outcomes name as a gap. The monotonic clock is never
 * cut in an engine, because its timers and waits run on it.
 */
export const STORAGE_ENGINE_CLOCK = Object.freeze({ mechanism: "engine-preload-guest", products: Object.freeze(["mongodb", "mysql", "postgres", "redis"]) });
/**
 * A synthetic hashed credential in a seeded record: a column named for a
 * hashed password, PIN, secret or token (`password_hash`, `password_digest`,
 * `encrypted_password`, `hashedToken`, …) holding a well-formed one-way hash
 * (bcrypt, argon2, scrypt, PBKDF2, SHA-crypt). A hash is not a credential, so
 * proof intents may carry it in a storage seed, where a schema often requires
 * one. Plaintext, keys, tokens, ciphertexts and any other value in such a
 * column are still credentials and are refused, as is any credential-named
 * field outside a seeded record.
 */
export function syntheticCredentialHash(column, value) {
  if (typeof column !== "string" || typeof value !== "string" || value.length > 256) return false;
  const name = column.toLowerCase().replace(/[^a-z0-9]/gu, "");
  const secret = "(?:password|passwd|pwd|passcode|passphrase|pin|secret|token|apikey|credential)s?";
  if (!new RegExp(`^[a-z0-9]*?${secret}(?:hash|hashed|digest|crypt|crypted|encrypted)$|^(?:hashed|encrypted|crypted)${secret}$`, "u").test(name)) return false;
  return CREDENTIAL_HASH_FORMATS.some((format) => format.test(value));
}
const CREDENTIAL_HASH_FORMATS = Object.freeze([
  /^\$2[abxy]?\$(?:0[4-9]|[12][0-9]|3[01])\$[./A-Za-z0-9]{53}$/u,
  /^(?:argon2\$)?\$argon2(?:id|i|d)\$v=[0-9]{1,3}\$m=[0-9]{1,10},t=[0-9]{1,4},p=[0-9]{1,3}\$[A-Za-z0-9+/]{8,88}\$[A-Za-z0-9+/]{16,172}$/u,
  /^bcrypt_sha256\$\$2[aby]\$(?:0[4-9]|[12][0-9]|3[01])\$[./A-Za-z0-9]{53}$/u,
  /^pbkdf2_sha(?:1|256|512)\$[0-9]{1,8}\$[A-Za-z0-9./+]{1,64}\$[A-Za-z0-9./+]{20,172}={0,2}$/u,
  /^(?:pbkdf2:sha(?:1|256|512)(?::[0-9]{1,8})?|scrypt:[0-9]{1,8}:[0-9]{1,3}:[0-9]{1,3})\$[A-Za-z0-9]{1,64}\$[a-f0-9]{40,256}$/u,
  /^\$scrypt\$ln=[0-9]{1,2},r=[0-9]{1,3},p=[0-9]{1,3}\$[A-Za-z0-9+/.]{8,88}\$[A-Za-z0-9+/.]{16,172}$/u,
  /^\$[56]\$(?:rounds=[0-9]{4,9}\$)?[./A-Za-z0-9]{1,16}\$[./A-Za-z0-9]{43,86}$/u,
]);
/**
 * The seeded records anywhere in a JSON value: the rows of every SQL dataset
 * and the documents of every document dataset. Credential filters let a
 * record's own fields hold a synthetic hashed credential, nothing else.
 */
export function storageSeedRecords(root) {
  const records = new Set();
  const visit = (value, depth) => {
    if (depth > 32 || !value || typeof value !== "object") return;
    if (Array.isArray(value)) { value.forEach((item) => visit(item, depth + 1)); return; }
    const groups = value.kind === "sql-rows" && Array.isArray(value.tables) ? value.tables.map((table) => table?.rows)
      : value.kind === "documents" && Array.isArray(value.collections) ? value.collections.map((collection) => collection?.documents) : [];
    for (const group of groups) if (Array.isArray(group)) for (const item of group) if (record(item)) records.add(item);
    Object.values(value).forEach((item) => visit(item, depth + 1));
  };
  visit(root, 0);
  return records;
}
/** The dataset shape each engine is seeded with. */
export const STORAGE_DATASET_KINDS = Object.freeze({
  postgres: "sql-rows", mysql: "sql-rows", sqlite: "sql-rows", redis: "redis-keys", mongodb: "documents",
  s3: "objects", gcs: "objects", kafka: "messages", rabbitmq: "messages",
});
/** The product an engine coordinate names when the repository declares none. */
export const STORAGE_CANONICAL_PRODUCTS = Object.freeze({
  postgres: "postgres", mysql: "mysql", sqlite: "sqlite", redis: "redis", mongodb: "mongodb",
  s3: "aws-s3", gcs: "google-cloud-storage", kafka: "kafka", rabbitmq: "rabbitmq",
});
/** The product run for an engine when the repository declares none (the canonical one when it can run at all). */
export const STORAGE_DEFAULT_PRODUCTS = Object.freeze({
  postgres: "postgres", mysql: "mysql", sqlite: "sqlite", redis: "redis", mongodb: "mongodb",
  s3: "minio", gcs: "fake-gcs-server", kafka: "kafka", rabbitmq: "rabbitmq",
});
/** How a run's use of the engine is observed: every command it served, or only the state it left. */
export const STORAGE_OBSERVATIONS = Object.freeze(["commands", "state"]);
export const SCHEMA_APPLIERS = Object.freeze(["application-image", "engine-client", "tool-image"]);

const profile = (id, engine, product, version, line, image, observation) => Object.freeze({ id, engine, product, version, line, image, observation });
/**
 * Every engine image a storage world may run, pinned by digest. `line` is the
 * release line a declared version is matched on (a declared `15.4` runs the
 * pinned `15` line; a declared `8` runs the newest pinned `8.x` line).
 */
export const STORAGE_ENGINE_PROFILES = Object.freeze([
  profile("postgres-13", "postgres", "postgres", "13.23", "13", "postgres:13-alpine@sha256:fb9065b6e3e213bdc07edd372a5b2a26245840b7fb65d1fd8b6700106d51805c", "commands"),
  profile("postgres-14", "postgres", "postgres", "14.24", "14", "postgres:14-alpine@sha256:4ea9e5ed06591da7ea23eb65465e8d3187fe79f4d5ec3ae976d29a33b013e77a", "commands"),
  profile("postgres-15", "postgres", "postgres", "15.19", "15", "postgres:15-alpine@sha256:f7d23353e1b15400d22ebe31189f4d314b87a4c129cc400c8c2d8d4ca127bf81", "commands"),
  profile("postgres-16", "postgres", "postgres", "16.15", "16", "postgres:16-alpine@sha256:721873c34ceb9f8d8fc265984940dc982404c105f19ad51be9fdc5970a6080ea", "commands"),
  profile("postgres-17", "postgres", "postgres", "17.11", "17", "postgres:17-alpine@sha256:b0f9560a2de083e2cc7382e75f808c7381a32852a7ec49117deedb300e552b24", "commands"),
  profile("postgres-18", "postgres", "postgres", "18.6", "18", "postgres:18-alpine@sha256:77f585114c32fbca283dc835b0596f4e52b51b4c6662d7810b2f4084f60a1873", "commands"),
  profile("mysql-8.0", "mysql", "mysql", "8.0.46", "8.0", "mysql:8.0@sha256:7dcddc01f13bab2f15cde676d44d01f61fc9f99fe7785e86196dfc07d358ae2b", "commands"),
  profile("mysql-8.4", "mysql", "mysql", "8.4.11", "8.4", "mysql:8.4@sha256:6ea90827b1100f8f2ae306a539f86d2c264a26ed435a2a9f75551dd5c3aeb242", "commands"),
  profile("mysql-9.7", "mysql", "mysql", "9.7.2", "9.7", "mysql:9@sha256:e2bde46db6563855d7177adb5f0b57b9dc663f5a20927a90f4259d3312068497", "commands"),
  profile("mariadb-10.6", "mysql", "mariadb", "10.6.28", "10.6", "mariadb:10.6@sha256:40153feb479c0da88b5cfe3f50f44c91f7baf05a1b7bcc5beb7eb37a890a8f16", "commands"),
  profile("mariadb-10.11", "mysql", "mariadb", "10.11.19", "10.11", "mariadb:10.11@sha256:7f22313fc130a377a44999965bcb0a08dd5b21e8502824c1b864f792f9bc66ab", "commands"),
  profile("mariadb-11.4", "mysql", "mariadb", "11.4.13", "11.4", "mariadb:11.4@sha256:70cc072b29b4a89ae07abb2d4da2c64678a7f2dfe092751bb51c87d67dc1338b", "commands"),
  profile("redis-6.2", "redis", "redis", "6.2.24", "6.2", "redis:6.2-alpine@sha256:b362b5dff9d14d961dc3352db4776aba6a8c53ca2661d7c74ad2c121f82cdaea", "commands"),
  profile("redis-7.2", "redis", "redis", "7.2.16", "7.2", "redis:7.2-alpine@sha256:29e8589c3f9ba699b5f7aa4b3c7733c58852a3626439e619aa0ee78de08c6ca0", "commands"),
  profile("redis-7.4", "redis", "redis", "7.4.11", "7.4", "redis:7.4-alpine@sha256:858f009f9709ce576febc734aa78b8f6d624b82571f9ddb6bda4377c833b3499", "commands"),
  profile("redis-8.10", "redis", "redis", "8.10.2", "8.10", "redis:8-alpine@sha256:3811787313eba226a2ef38658c6ccb91cd5e110edc89c37767de373120a0e5a0", "commands"),
  profile("mongodb-6.0", "mongodb", "mongodb", "6.0.28", "6.0", "mongo:6.0@sha256:8b6d8f5bbedb25cb73517b65cf99f13aeb75ad5b157a56c479287a840bbad3ac", "commands"),
  profile("mongodb-7.0", "mongodb", "mongodb", "7.0.43", "7.0", "mongo:7.0@sha256:9854f7139445d766a9523571d6f047530c45547460ffcf8259eb2bf4264632ca", "commands"),
  profile("mongodb-8.0", "mongodb", "mongodb", "8.0.32", "8.0", "mongo:8.0@sha256:4968f22d0c6c10ef29952f3e807f62872ba22b3312f25803564fbfc08255efc2", "commands"),
  profile("minio-2026.08", "s3", "minio", "RELEASE.2026-08-04T00-00-00Z", "RELEASE.2026-08-04T00-00-00Z", "pgsty/minio@sha256:b6bfe7239bfc83fb90d31612d9704d86039dd714f7904b3f1ad68f211e602372", "commands"),
  profile("fake-gcs-server-1.54", "gcs", "fake-gcs-server", "1.54.0", "1.54", "fsouza/fake-gcs-server:1.54.0@sha256:3730da0e31f7e5186a90ec4899dc2c336104e7599df400411392ef17e684c31f", "state"),
  profile("kafka-3.9", "kafka", "kafka", "3.9.1", "3.9", "apache/kafka:3.9.1@sha256:4ceccc577f03f51f6af8dbfda55194d0d892f4fa7913ffbded567ce3895622ed", "state"),
  profile("redpanda-24.3", "kafka", "redpanda", "24.3.18", "24.3", "redpandadata/redpanda:v24.3.18@sha256:5c6bdbaf30c97de1ebc2ad417b7d02e0bdb5bf88e243bd3079d74bfde9c7754f", "state"),
  profile("rabbitmq-3.13", "rabbitmq", "rabbitmq", "3.13.7", "3.13", "rabbitmq:3.13-management-alpine@sha256:606d8c0d6b3c18d1da9afc53bc7cdb2a8d5486df91b5a9830e9e07626c9ae281", "state"),
  profile("rabbitmq-4.0", "rabbitmq", "rabbitmq", "4.0.9", "4.0", "rabbitmq:4.0-management-alpine@sha256:04ceb05eacb6c9336ea253d23829c81f6eb87eca7b13dae46d5f9b2beb49f7ff", "state"),
  profile("sqlite-3.46", "sqlite", "sqlite", "3.46.1", "3.46", "keinos/sqlite3:3.46.1@sha256:055d4be20d868f4077598cbbc33ce4ff39dbefbbe0b87e39ca7b70f9f51caf51", "state"),
]);
/** Migration tools that run from their own pinned image against the engine. */
export const STORAGE_TOOL_IMAGES = Object.freeze({
  flyway: "flyway/flyway:11.10-alpine@sha256:de6bc28fa30c8b6b9f8118e0d283016a1943b79633d5f27b285bb7793a6ec5bd",
  liquibase: "liquibase/liquibase:4.31@sha256:dc2e5237941efb92cc6ae0cffd40a5b6f476559d5ed20fd7ca711df4895997a3",
  helper: "alpine:3.21@sha256:ce64758a109eb420d874a118f87920e625e12d3634e03b4a5573fd9f6e5d3507",
});
export const STORAGE_WORLD_LIMITS = Object.freeze({
  cuts: 8, groups: 32, records: 200, totalRecords: 1000, datasetBytes: 256 * 1024, columns: 128, tables: 128, runs: 3, aliases: 8, env: 8,
});

const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const identifierPattern = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/u;
const envPattern = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
const aliasPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u;
const bucketPattern = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u;
const channelPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,248}$/u;
const toolPattern = /^[a-z][a-z0-9-]{1,31}$/u;

/**
 * The pinned profile a storage world runs for one engine, given what the
 * repository declares (`{ product, version }`, either may be null). Returns the
 * profile and whether it matched a declared version, or null when the declared
 * product or version has no pinned image (the candidate stays open).
 */
export function selectStorageEngineProfile(engine, declared = null) {
  if (!STORAGE_ENGINES.includes(engine)) throw new Error("Storage engine is invalid.");
  const product = declared?.product ?? STORAGE_DEFAULT_PRODUCTS[engine];
  const version = declared?.version ?? null;
  const lines = STORAGE_ENGINE_PROFILES.filter((item) => item.engine === engine && item.product === product);
  if (!lines.length) return null;
  if (version === null) return freeze({ profile: lines[lines.length - 1], match: declared?.product ? "declared-product" : "default" });
  const wanted = String(version).replace(/^v/u, "").split(/[.-]/u);
  const matching = lines.filter((item) => {
    const line = item.line.split(".");
    const shared = Math.min(line.length, wanted.length);
    return line.slice(0, shared).join(".") === wanted.slice(0, shared).join(".");
  });
  return matching.length ? freeze({ profile: matching[matching.length - 1], match: "declared-version" }) : null;
}

/** `engine` when the pinned profile is the product the repository uses (or the engine names), `emulator` otherwise. */
export function storageProfileBasis(profileValue, declaredProduct = null) {
  const pinned = pinnedProfile(profileValue);
  return pinned.product === (declaredProduct ?? STORAGE_CANONICAL_PRODUCTS[pinned.engine]) ? "engine" : "emulator";
}

/** Validates the synthetic dataset for one engine, structurally and within its bounds. */
export function validateStorageDataset(engine, value) {
  const kind = STORAGE_DATASET_KINDS[engine];
  if (!kind) throw new Error("Storage engine is invalid.");
  if (!record(value) || value.kind !== kind) throw new Error(`A ${engine} dataset must be a ${kind} dataset.`);
  const encoded = canonicalAssuranceJson(value);
  if (typeof encoded !== "string" || Buffer.byteLength(encoded) > STORAGE_WORLD_LIMITS.datasetBytes) throw new Error("Storage dataset exceeds its byte limit.");
  let total = 0;
  const count = (items, label) => {
    if (!Array.isArray(items) || items.length > STORAGE_WORLD_LIMITS.records) throw new Error(`Storage dataset ${label} must be a list of at most ${STORAGE_WORLD_LIMITS.records} records.`);
    total += items.length;
    if (total > STORAGE_WORLD_LIMITS.totalRecords) throw new Error("Storage dataset has too many records.");
    return items;
  };
  const groups = (items, field, label, name) => {
    if (!Array.isArray(items) || items.length > STORAGE_WORLD_LIMITS.groups) throw new Error(`Storage dataset ${label} must be a bounded list.`);
    const names = items.map((item) => { if (!record(item) || !name(item.name)) throw new Error(`Storage dataset ${label} names are invalid.`); return item.name; });
    if (new Set(names).size !== names.length) throw new Error(`Storage dataset names one of its ${label} twice.`);
    return items.map((item) => { exact(item, ["name", field], `${label} entry`); return item; });
  };
  switch (kind) {
    case "sql-rows":
      exact(value, ["kind", "tables"], "sql dataset");
      return freeze({ kind, tables: groups(value.tables, "rows", "tables", (name) => typeof name === "string" && identifierPattern.test(name)).map((table) => ({ name: table.name,
        rows: count(table.rows, `table ${table.name}`).map((row) => {
          if (!record(row) || !Object.keys(row).length || Object.keys(row).length > STORAGE_WORLD_LIMITS.columns || Object.keys(row).some((column) => !identifierPattern.test(column))) throw new Error(`A row of ${table.name} must name its columns.`);
          for (const cell of Object.values(row)) jsonValue(cell, `a value of ${table.name}`);
          return structuredClone(row);
        }) })) });
    case "redis-keys":
      exact(value, ["kind", "keys"], "redis dataset");
      if (!Array.isArray(value.keys)) throw new Error("A redis dataset lists its keys.");
      count(value.keys, "keys");
      if (new Set(value.keys.map((item) => item?.key)).size !== value.keys.length) throw new Error("A redis dataset names one key twice.");
      return freeze({ kind, keys: value.keys.map(redisKey) });
    case "documents":
      exact(value, ["kind", "database", "collections"], "document dataset");
      if (typeof value.database !== "string" || !identifierPattern.test(value.database)) throw new Error("A document dataset names its database.");
      return freeze({ kind, database: value.database, collections: groups(value.collections, "documents", "collections", (name) => typeof name === "string" && identifierPattern.test(name)).map((collection) => ({ name: collection.name,
        documents: count(collection.documents, `collection ${collection.name}`).map((document) => { if (!record(document)) throw new Error(`A document of ${collection.name} must be an object.`); jsonValue(document, "a document"); return structuredClone(document); }) })) });
    case "objects":
      exact(value, ["kind", "buckets"], "object dataset");
      return freeze({ kind, buckets: groups(value.buckets, "objects", "buckets", (name) => typeof name === "string" && bucketPattern.test(name)).map((bucket) => {
        const objects = count(bucket.objects, `bucket ${bucket.name}`).map((object) => {
          if (!record(object)) throw new Error("A stored object is invalid.");
          exact(object, ["key", "content", "contentType"], "stored object");
          if (typeof object.key !== "string" || !object.key || object.key.length > 1024 || object.key.startsWith("/") || /[\0-\x1f\\]/u.test(object.key) || object.key.split("/").some((part) => part === "." || part === ".."))
            throw new Error("A stored object key is invalid.");
          if (typeof object.content !== "string" || object.content.includes("\0") || typeof object.contentType !== "string" || !/^[a-z]+\/[A-Za-z0-9.+-]{1,64}$/u.test(object.contentType)) throw new Error("A stored object needs text content and a content type.");
          return { key: object.key, content: object.content, contentType: object.contentType };
        });
        if (new Set(objects.map((object) => object.key)).size !== objects.length) throw new Error(`Bucket ${bucket.name} names one key twice.`);
        return { name: bucket.name, objects };
      }) });
    default:
      exact(value, ["kind", "channels"], "message dataset");
      return freeze({ kind, channels: groups(value.channels, "messages", "channels", (name) => typeof name === "string" && channelPattern.test(name)).map((channel) => ({ name: channel.name,
        messages: count(channel.messages, `channel ${channel.name}`).map((message) => {
          if (!record(message)) throw new Error("A message is invalid.");
          exact(message, ["key", "value"], "message");
          if ((message.key !== null && (typeof message.key !== "string" || message.key.length > 1024)) || typeof message.value !== "string" || message.value.includes("\0")) throw new Error("A message needs a text value and a text or null key.");
          return { key: message.key, value: message.value };
        }) })) });
  }
}

/** Records a dataset seeds: rows, keys, documents, objects or messages. */
export function storageDatasetRecords(dataset) {
  switch (dataset.kind) {
    case "sql-rows": return dataset.tables.reduce((sum, table) => sum + table.rows.length, 0);
    case "redis-keys": return dataset.keys.length;
    case "documents": return dataset.collections.reduce((sum, collection) => sum + collection.documents.length, 0);
    case "objects": return dataset.buckets.reduce((sum, bucket) => sum + bucket.objects.length, 0);
    default: return dataset.channels.reduce((sum, channel) => sum + channel.messages.length, 0);
  }
}

/**
 * The schema an engine reported after the repository's migrations ran. SQL
 * engines report every table with its columns; other engines are schemaless.
 */
export function validateStorageSchema(value) {
  if (!record(value)) throw new Error("Storage schema is invalid.");
  if (value.kind === "schemaless") { exact(value, ["kind"], "schemaless schema"); return freeze({ kind: "schemaless" }); }
  exact(value, ["kind", "tables"], "sql schema");
  if (value.kind !== "sql" || !Array.isArray(value.tables) || value.tables.length > STORAGE_WORLD_LIMITS.tables) throw new Error("A SQL schema lists at most 128 tables.");
  const tables = value.tables.map((table) => {
    if (!record(table)) throw new Error("A schema table is invalid.");
    exact(table, ["name", "columns"], "schema table");
    if (typeof table.name !== "string" || !identifierPattern.test(table.name) || !Array.isArray(table.columns) || !table.columns.length || table.columns.length > STORAGE_WORLD_LIMITS.columns) throw new Error("A schema table needs a name and its columns.");
    const columns = table.columns.map((column) => {
      if (!record(column)) throw new Error("A schema column is invalid.");
      exact(column, ["name", "type", "nullable", "hasDefault", "generated"], "schema column");
      if (typeof column.name !== "string" || !identifierPattern.test(column.name) || typeof column.type !== "string" || !/^[a-z][a-z0-9 _(),.]{0,63}$/u.test(column.type)
        || typeof column.nullable !== "boolean" || typeof column.hasDefault !== "boolean" || typeof column.generated !== "boolean") throw new Error(`Column ${String(column.name)} of ${table.name} is invalid.`);
      return { name: column.name, type: column.type, nullable: column.nullable, hasDefault: column.hasDefault, generated: column.generated };
    });
    order(columns.map((column) => column.name), `columns of ${table.name}`);
    return { name: table.name, columns };
  });
  order(tables.map((table) => table.name), "schema tables");
  return freeze({ kind: "sql", tables });
}

/**
 * Checks a dataset against the schema the engine reported: every table and
 * column must exist, no generated column is written, every column that is
 * neither nullable nor defaulted is given, and every value fits its column's
 * type family. Constraints the schema does not describe (keys, checks) are the
 * engine's to enforce when the rows are inserted.
 */
export function validateDatasetAgainstSchema(datasetValue, schemaValue) {
  const schema = validateStorageSchema(schemaValue);
  const dataset = datasetValue;
  if (dataset?.kind !== "sql-rows") {
    if (schema.kind !== "schemaless") throw new Error("Only a SQL dataset fits a SQL schema.");
    return freeze({ records: storageDatasetRecords(dataset) });
  }
  if (schema.kind !== "sql") throw new Error("A SQL dataset needs the SQL schema its engine reported.");
  const tables = new Map(schema.tables.map((table) => [table.name, table]));
  for (const table of dataset.tables) {
    const real = tables.get(table.name);
    if (!real) throw new Error(`The dataset seeds table ${table.name}, which the migrated schema does not have.`);
    const columns = new Map(real.columns.map((column) => [column.name, column]));
    const required = real.columns.filter((column) => !column.nullable && !column.hasDefault && !column.generated).map((column) => column.name);
    table.rows.forEach((row, index) => {
      for (const [name, value] of Object.entries(row)) {
        const column = columns.get(name);
        if (!column) throw new Error(`Row ${index + 1} of ${table.name} sets column ${name}, which the table does not have.`);
        if (column.generated) throw new Error(`Row ${index + 1} of ${table.name} writes generated column ${name}.`);
        if (value === null) { if (!column.nullable) throw new Error(`Row ${index + 1} of ${table.name} sets non-nullable column ${name} to null.`); continue; }
        if (!fitsColumn(column.type, value)) throw new Error(`Row ${index + 1} of ${table.name} gives column ${name} (${column.type}) a value of the wrong type.`);
      }
      for (const name of required) if (!Object.hasOwn(row, name)) throw new Error(`Row ${index + 1} of ${table.name} omits required column ${name}.`);
    });
  }
  return freeze({ records: storageDatasetRecords(dataset) });
}

/** The type family a SQL column type belongs to, as seeding reads it. */
export function sqlTypeFamily(type) {
  const value = String(type).toLowerCase();
  if (/^tinyint\(1\)/u.test(value) || /^(?:boolean|bool)\b/u.test(value)) return "boolean";
  if (/^(?:smallint|integer|int|int2|int4|int8|bigint|tinyint|mediumint|smallserial|serial|bigserial|year)\b/u.test(value)) return "integer";
  if (/^(?:numeric|decimal|real|double|float|float4|float8|money|dec|fixed)\b/u.test(value)) return "number";
  if (/^(?:jsonb?)\b/u.test(value)) return "json";
  if (/^uuid\b/u.test(value)) return "uuid";
  if (/^(?:date|time|timestamp|datetime|timestamptz|timetz|interval)\b/u.test(value)) return "temporal";
  if (/^(?:bytea|blob|tinyblob|mediumblob|longblob|binary|varbinary|bit)\b/u.test(value)) return "binary";
  if (/^(?:text|char|character|varchar|nvarchar|nchar|tinytext|mediumtext|longtext|citext|enum|set|name|clob|string|inet|cidr|macaddr|xml)\b/u.test(value)) return "text";
  return "other";
}
function fitsColumn(type, value) {
  switch (sqlTypeFamily(type)) {
    case "boolean": return typeof value === "boolean" || value === 0 || value === 1;
    case "integer": return Number.isSafeInteger(value) || (typeof value === "string" && /^-?[0-9]{1,19}$/u.test(value));
    case "number": return (typeof value === "number" && Number.isFinite(value)) || (typeof value === "string" && /^-?[0-9]+(?:\.[0-9]+)?(?:e[-+]?[0-9]+)?$/iu.test(value));
    case "json": return true;
    case "uuid": return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value);
    case "temporal": return typeof value === "string" && /^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:[T ][0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:\.[0-9]{1,9})?)?(?:Z|[+-][0-9]{2}(?::?[0-9]{2})?)?)?$|^[0-9]{2}:[0-9]{2}(?::[0-9]{2})?$/u.test(value);
    case "binary": return false;
    case "text": return typeof value === "string";
    default: return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
  }
}

/**
 * Admit a plan as a storage world: the world plan admission with the engine
 * mechanism only, and nothing of another tier.
 */
export function admitStorageWorldPlan(plan, inventory) {
  const admission = admitWorldPlan(plan, inventory, STORAGE_WORLD_MECHANISMS);
  const { inputs, controls, clock, randomSeed, cuts, networkModels } = admission.plan;
  if (inputs.arguments.length || inputs.argv.length || Object.keys(inputs.env).length || inputs.files.length || inputs.stdin !== null || controls !== null || clock !== null || randomSeed !== null || networkModels.length)
    throw new Error("A storage world installs storage cuts only; process inputs, controls, network models, clock and randomness belong to their own tiers.");
  if (!cuts.length) throw new Error("A storage world needs at least one storage cut.");
  if (cuts.length > STORAGE_WORLD_LIMITS.cuts) throw new Error(`A storage world runs at most ${STORAGE_WORLD_LIMITS.cuts} engines.`);
  return admission;
}

/**
 * Admit a whole storage world `{ inventory, plan, datasets }`: the plan, and one
 * dataset per cut of the shape its engine takes. A cut that seeds data must
 * carry the `seed` capability, and a cut without it seeds nothing.
 */
export function admitStorageWorld(world) {
  if (!record(world)) throw new Error("A storage world is { inventory, plan, datasets }.");
  exact(world, ["inventory", "plan", "datasets"], "storage world");
  const inventory = validateBoundaryInventory(world.inventory);
  const admission = admitStorageWorldPlan(world.plan, inventory);
  if (!record(world.datasets)) throw new Error("Storage world datasets map cut ids to datasets.");
  const candidates = new Map(inventory.candidates.map((candidate) => [candidate.id, candidate]));
  for (const id of Object.keys(world.datasets)) if (!admission.plan.cuts.some((cut) => cut.candidateId === id)) throw new Error(`Storage world seeds ${id}, which it does not cut.`);
  const datasets = admission.plan.cuts.map((cut) => {
    const { engine, dsnEnv } = candidates.get(cut.candidateId).coordinate;
    if (!Object.hasOwn(world.datasets, cut.candidateId)) throw new Error(`Storage cut ${cut.candidateId} has no dataset.`);
    const dataset = validateStorageDataset(engine, world.datasets[cut.candidateId]);
    const records = storageDatasetRecords(dataset);
    if (records > 0 && !cut.capabilities.includes("seed")) throw new Error(`Storage cut ${cut.candidateId} seeds data without the seed capability.`);
    if (records === 0 && cut.capabilities.includes("seed")) throw new Error(`Storage cut ${cut.candidateId} has the seed capability but seeds nothing.`);
    return { candidateId: cut.candidateId, engine, dsnEnv, dataset, digest: assuranceDigest(dataset), records };
  });
  const body = { kind: "WorldsStorageWorldAdmission", version: 1, planDigest: admission.planDigest, inventoryDigest: admission.inventoryDigest, datasets: datasets.map(({ candidateId, digest }) => ({ candidateId, digest })) };
  return freeze({ admission, inventory, datasets, body, digest: assuranceDigest(body) });
}

/**
 * Re-admit a storage world from the world the proof was asked to run and check
 * the evidence an adapter returned for it: one engine per admitted cut, each a
 * pinned profile of the product its declaration selects, bound through the
 * cut's environment variable, migrated to a schema the admitted dataset fits,
 * seeded with exactly that dataset, and reset to the same state before every
 * run. A cut's basis must be the basis its profile has, and no storage cut
 * claims a calibration receipt.
 */
export function validateStorageWorldEvidence(evidence, world) {
  if (!record(evidence)) throw new Error("Storage world evidence is invalid.");
  exact(evidence, ["kind", "version", "admittedDigest", "planDigest", "inventoryDigest", "engines", "receipt", "logDigest"], "storage world evidence");
  if (evidence.kind !== "WorldsStorageWorldEvidence" || evidence.version !== 1) throw new Error("Storage world evidence kind or version is invalid.");
  const admitted = admitStorageWorld(world);
  const { admission } = admitted;
  if (evidence.planDigest !== admission.planDigest || evidence.inventoryDigest !== admission.inventoryDigest) throw new Error("Storage world evidence is for a different plan or inventory.");
  if (evidence.admittedDigest !== admitted.digest) throw new Error("Storage world evidence ran a different admitted world.");
  if (!digest(evidence.logDigest)) throw new Error("Storage world evidence log digest is invalid.");
  const receipt = validateWorldExecutionReceipt(evidence.receipt, admission);
  if (receipt.escapes.some((escape) => escape.coordinate.kind !== "storage")) throw new Error("A storage world receipt records only storage escapes.");
  if (!Array.isArray(evidence.engines) || evidence.engines.length !== admitted.datasets.length) throw new Error("Storage world evidence must carry one engine per admitted cut.");
  const engines = new Map();
  for (const value of evidence.engines) {
    const entry = engineEntry(value);
    const seeded = admitted.datasets.find((item) => item.candidateId === entry.cutId);
    if (!seeded || engines.has(entry.cutId)) throw new Error(`Storage world engine ${String(entry.cutId)} is not one admitted cut.`);
    if (entry.engine !== seeded.engine || entry.profile.engine !== seeded.engine) throw new Error(`Storage world engine ${entry.cutId} runs another engine than its cut names.`);
    const selected = selectStorageEngineProfile(seeded.engine, entry.declared);
    if (!selected || selected.profile.id !== entry.profile.id || selected.match !== entry.match) throw new Error(`Storage world engine ${entry.cutId} runs a profile its declaration does not select.`);
    if (!entry.binding.env.includes(seeded.dsnEnv)) throw new Error(`Storage world engine ${entry.cutId} was not bound through ${seeded.dsnEnv}.`);
    if (entry.observation !== entry.profile.observation) throw new Error(`Storage world engine ${entry.cutId} claims an observation its profile does not have.`);
    if (entry.seed.datasetDigest !== seeded.digest || entry.seed.records !== seeded.records) throw new Error(`Storage world engine ${entry.cutId} was seeded with another dataset.`);
    if ((seeded.dataset.kind === "sql-rows") !== (entry.schema.definition.kind === "sql")) throw new Error(`Storage world engine ${entry.cutId} reports a schema of the wrong kind.`);
    validateDatasetAgainstSchema(seeded.dataset, entry.schema.definition);
    if (new Set(entry.runs.map((run) => run.startDigest)).size !== 1) throw new Error(`Storage world engine ${entry.cutId} did not start every run from the same seeded state.`);
    if (new Set(entry.runs.map((run) => canonicalAssuranceJson([run.finalDigest, run.commandsDigest]))).size !== 1) throw new Error(`Storage world engine ${entry.cutId} ended its runs in different states.`);
    engines.set(entry.cutId, entry);
  }
  for (const cut of receipt.cuts) {
    const entry = engines.get(cut.candidateId);
    if (cut.basis !== storageProfileBasis(entry.profile, entry.declared?.product ?? null)) throw new Error(`Storage cut ${cut.candidateId} claims a basis its engine profile does not have.`);
    if (cut.calibration !== null) throw new Error(`Storage cut ${cut.candidateId} claims a calibration; an engine's fidelity comes from its profile.`);
    if (cut.evidenceDigest !== assuranceDigest(entry)) throw new Error(`Storage cut ${cut.candidateId} receipt does not bind its engine evidence.`);
    const run = entry.runs[0];
    const calls = entry.observation === "commands" ? run.commands : run.diff.added + run.diff.removed;
    if (cut.installed && cut.calls !== calls) throw new Error(`Storage cut ${cut.candidateId} reports calls its runs do not show.`);
  }
  return freeze({ admission, admitted, receipt, engines: [...engines.values()], digest: assuranceDigest({ planDigest: admission.planDigest, receiptDigest: receipt.digest }) });
}

/**
 * The outcome of each storage cut, read only from the receipt at `now`. A cut is
 * satisfied when its engine was installed and, where the engine reports every
 * command, the program used it at all. What the world could not see is named:
 * an engine observed only through its final state did not show its reads, and
 * an engine run at a default version did not match a declared one.
 */
export function storageCutOutcomes(validated, now) {
  const cuts = validated.receipt.cuts.map((cut) => {
    const entry = validated.engines.find((item) => item.cutId === cut.candidateId);
    const reasons = [...(cut.installed ? [] : ["not-installed"]), ...(cut.installed && entry.observation === "commands" && cut.calls === 0 ? ["never-called"] : []), ...cut.unused.map((item) => `unused:${item.operation}`), ...cut.unexpected.map((item) => `unexpected:${item.operation}:${item.reason}`)];
    const run = entry.runs[0];
    return freeze({
      candidateId: cut.candidateId, engine: entry.engine, product: entry.profile.product, version: entry.profile.version, image: entry.profile.image, match: entry.match,
      basis: cut.basis, fidelity: cutFidelity(cut, now), calls: cut.calls, observation: entry.observation, schema: { tool: entry.schema.tool, applier: entry.schema.applier, digest: entry.schema.digest },
      seed: { ...entry.seed }, diff: structuredClone(run.diff), clock: entry.clock ? { ...entry.clock, instants: [...entry.clock.instants] } : null, satisfied: reasons.length === 0, reasons,
    });
  });
  const gaps = [
    ...validated.engines.filter((entry) => entry.observation === "state").map((entry) => freeze({ code: "storage-commands-unobserved", cutId: entry.cutId, detail: `${entry.profile.product} reports no per-command log; the world saw only the state it ended in, so reads left no trace.` })),
    ...validated.engines.filter((entry) => entry.match === "default").map((entry) => freeze({ code: "storage-version-undeclared", cutId: entry.cutId, detail: `The repository declares no ${entry.engine} version; the world ran ${entry.profile.product} ${entry.profile.version}.` })),
    ...validated.engines.filter((entry) => entry.schema.tool === null && entry.schema.definition.kind === "sql").map((entry) => freeze({ code: "storage-schema-unmigrated", cutId: entry.cutId, detail: "No migration the world could run was found; the engine started with an empty schema." })),
    // SQLite runs inside the program, so its clock is the program's (the process tier's cut).
    ...validated.engines.filter((entry) => entry.engine !== "sqlite" && !entry.clock?.installed).map((entry) => freeze({ code: "storage-engine-clock-uncut", cutId: entry.cutId,
      detail: entry.clock ? `The world's clock guest did not load into ${entry.profile.product}, so the engine's own clock (DEFAULT now(), server time) followed the host's.`
        : `${entry.profile.product}'s own clock (DEFAULT now(), server time) followed the host's: ${STORAGE_ENGINE_CLOCK.products.includes(entry.profile.product) ? "the world had no wall clock cut to drive it" : "the world cannot cut this engine's clock"}. Runs whose stored state depends on it are refused.` })),
    ...validated.receipt.escapes.map((escape) => freeze({ code: "storage-escape", cutId: null, detail: `The program reached ${escape.coordinate.engine} through ${escape.coordinate.dsnEnv} ${escape.attempts} time(s), which no admitted cut models.` })),
  ];
  return freeze({ cuts, gaps });
}

function engineEntry(value) {
  if (!record(value)) throw new Error("Storage world engine is invalid.");
  exact(value, ["cutId", "engine", "profile", "declared", "match", "binding", "schema", "seed", "runs", "observation", "clock"], "storage world engine");
  if (!STORAGE_ENGINES.includes(value.engine)) throw new Error("Storage world engine names an unknown engine.");
  const pinned = pinnedProfile(value.profile);
  let declared = null;
  if (value.declared !== null) {
    if (!record(value.declared)) throw new Error("A storage engine declaration is invalid.");
    exact(value.declared, ["product", "version"], "storage engine declaration");
    if ((value.declared.product !== null && (typeof value.declared.product !== "string" || !toolPattern.test(value.declared.product))) || (value.declared.version !== null && (typeof value.declared.version !== "string" || !/^v?[0-9A-Za-z][0-9A-Za-z.-]{0,63}$/u.test(value.declared.version))))
      throw new Error("A storage engine declaration names a product and a version, either of which may be null.");
    declared = { product: value.declared.product, version: value.declared.version };
  }
  if (!["declared-version", "declared-product", "default"].includes(value.match)) throw new Error("A storage engine match is invalid.");
  if (!record(value.binding)) throw new Error("A storage engine binding is invalid.");
  exact(value.binding, ["env", "hosts"], "storage engine binding");
  const env = list(value.binding.env, 1, STORAGE_WORLD_LIMITS.env, "binding env");
  if (env.some((name) => typeof name !== "string" || !envPattern.test(name))) throw new Error("A storage engine binding names environment variables.");
  order(env, "binding env");
  const hosts = list(value.binding.hosts, 1, STORAGE_WORLD_LIMITS.aliases, "binding hosts");
  if (hosts.some((name) => typeof name !== "string" || !aliasPattern.test(name))) throw new Error("A storage engine binding names host names.");
  order(hosts, "binding hosts");
  if (!record(value.schema)) throw new Error("A storage engine schema is invalid.");
  exact(value.schema, ["tool", "applier", "migrationsDigest", "digest", "definition"], "storage engine schema");
  const definition = validateStorageSchema(value.schema.definition);
  if ((value.schema.tool === null) !== (value.schema.applier === null) || (value.schema.tool === null) !== (value.schema.migrationsDigest === null)
    || (value.schema.tool !== null && (typeof value.schema.tool !== "string" || !toolPattern.test(value.schema.tool) || !SCHEMA_APPLIERS.includes(value.schema.applier) || !digest(value.schema.migrationsDigest))))
    throw new Error("A storage engine schema names the tool and applier that migrated it, with the digest of its migrations, or none of them.");
  if (value.schema.digest !== assuranceDigest(definition)) throw new Error("A storage engine schema digest does not match its definition.");
  if (!record(value.seed)) throw new Error("A storage engine seed is invalid.");
  exact(value.seed, ["datasetDigest", "records"], "storage engine seed");
  if (!digest(value.seed.datasetDigest) || !Number.isSafeInteger(value.seed.records) || value.seed.records < 0) throw new Error("A storage engine seed names its dataset digest and record count.");
  const runs = list(value.runs, 1, STORAGE_WORLD_LIMITS.runs, "runs").map((run) => {
    if (!record(run)) throw new Error("A storage engine run is invalid.");
    exact(run, ["startDigest", "finalDigest", "commands", "commandsDigest", "diff"], "storage engine run");
    if (!digest(run.startDigest) || !digest(run.finalDigest)) throw new Error("A storage engine run names the state it started and ended in.");
    if (value.observation === "commands" ? !Number.isSafeInteger(run.commands) || run.commands < 0 || !digest(run.commandsDigest) : run.commands !== null || run.commandsDigest !== null)
      throw new Error("A storage engine run counts its commands exactly when its engine reports them.");
    return { startDigest: run.startDigest, finalDigest: run.finalDigest, commands: run.commands, commandsDigest: run.commandsDigest, diff: stateDiff(run.diff) };
  });
  if (!STORAGE_OBSERVATIONS.includes(value.observation)) throw new Error("A storage engine observation is invalid.");
  const clock = engineClock(value.clock, pinned);
  return { cutId: value.cutId, engine: value.engine, profile: { ...pinned }, declared, match: value.match, binding: { env: [...env], hosts: [...hosts] },
    schema: { tool: value.schema.tool, applier: value.schema.applier, migrationsDigest: value.schema.migrationsDigest, digest: value.schema.digest, definition }, seed: { datasetDigest: value.seed.datasetDigest, records: value.seed.records }, runs, observation: value.observation, clock };
}
/** The engine's own clock: null when it followed the host's, else the guest that answered it and the instants it answered with. */
function engineClock(value, profile) {
  if (value === null) return null;
  if (!record(value)) throw new Error("A storage engine clock is invalid.");
  exact(value, ["mechanism", "wall", "instants", "guestDigest", "installed"], "storage engine clock");
  if (value.mechanism !== STORAGE_ENGINE_CLOCK.mechanism || !STORAGE_ENGINE_CLOCK.products.includes(profile.product)) throw new Error(`A storage engine clock cut is not admitted for ${profile.product}.`);
  if (value.wall !== "frozen") throw new Error("A storage engine's wall clock is frozen at the world's instants.");
  const instants = list(value.instants, 1, 64, "engine clock instants");
  if (instants.some((instant) => typeof instant !== "string" || Number.isNaN(Date.parse(instant)) || new Date(Date.parse(instant)).toISOString() !== instant)) throw new Error("A storage engine clock names ISO instants.");
  if (!digest(value.guestDigest) || typeof value.installed !== "boolean") throw new Error("A storage engine clock names its guest and whether it loaded.");
  return { mechanism: value.mechanism, wall: value.wall, instants: [...instants], guestDigest: value.guestDigest, installed: value.installed };
}
function stateDiff(value) {
  if (!record(value)) throw new Error("A storage state diff is invalid.");
  exact(value, ["added", "removed", "groups"], "storage state diff");
  if (!Number.isSafeInteger(value.added) || value.added < 0 || !Number.isSafeInteger(value.removed) || value.removed < 0) throw new Error("A storage state diff counts what was added and removed.");
  const groups = list(value.groups, 0, STORAGE_WORLD_LIMITS.tables, "diff groups").map((group) => {
    if (!record(group)) throw new Error("A storage diff group is invalid.");
    exact(group, ["name", "added", "removed"], "storage diff group");
    if (typeof group.name !== "string" || !group.name || group.name.length > 256 || !Number.isSafeInteger(group.added) || group.added < 0 || !Number.isSafeInteger(group.removed) || group.removed < 0 || group.added + group.removed === 0)
      throw new Error("A storage diff group names what changed in it.");
    return { name: group.name, added: group.added, removed: group.removed };
  });
  order(groups.map((group) => group.name), "diff groups");
  if (groups.reduce((sum, group) => sum + group.added, 0) !== value.added || groups.reduce((sum, group) => sum + group.removed, 0) !== value.removed) throw new Error("A storage state diff does not add up.");
  return { added: value.added, removed: value.removed, groups };
}
function pinnedProfile(value) {
  const found = record(value) ? STORAGE_ENGINE_PROFILES.find((item) => item.id === value.id) : null;
  if (!found || canonicalAssuranceJson(found) !== canonicalAssuranceJson(value)) throw new Error("A storage engine profile must be one of the pinned profiles, exactly.");
  return found;
}
function redisKey(value) {
  if (!record(value)) throw new Error("A redis key is invalid.");
  exact(value, ["key", "type", "value"], "redis key");
  if (typeof value.key !== "string" || !value.key || value.key.length > 512 || /[\0-\x1f]/u.test(value.key)) throw new Error("A redis key name is invalid.");
  const strings = (items) => Array.isArray(items) && items.length <= STORAGE_WORLD_LIMITS.records && items.every((item) => typeof item === "string" && !item.includes("\0"));
  switch (value.type) {
    case "string": if (typeof value.value !== "string" || value.value.includes("\0")) throw new Error(`Redis string ${value.key} needs a text value.`); break;
    case "list": case "set": if (!strings(value.value) || (value.type === "set" && new Set(value.value).size !== value.value.length)) throw new Error(`Redis ${value.type} ${value.key} needs distinct text members.`); break;
    case "hash": if (!record(value.value) || Object.keys(value.value).length > STORAGE_WORLD_LIMITS.records || !strings(Object.values(value.value))) throw new Error(`Redis hash ${value.key} maps fields to text.`); break;
    case "zset": if (!Array.isArray(value.value) || value.value.length > STORAGE_WORLD_LIMITS.records || value.value.some((item) => !record(item) || Object.keys(item).sort().join() !== "member,score" || typeof item.member !== "string" || !Number.isFinite(item.score))) throw new Error(`Redis sorted set ${value.key} lists members and scores.`); break;
    default: throw new Error(`Redis key ${value.key} has an unknown type.`);
  }
  return { key: value.key, type: value.type, value: structuredClone(value.value) };
}
function jsonValue(value, label, depth = 0) {
  if (depth > 16) throw new Error(`${label} nests too deeply.`);
  if (value === null || typeof value === "boolean") return;
  if (typeof value === "number") { if (!Number.isFinite(value)) throw new Error(`${label} is not a finite number.`); return; }
  if (typeof value === "string") { if (value.includes("\0")) throw new Error(`${label} contains NUL.`); return; }
  if (Array.isArray(value)) { value.forEach((item) => jsonValue(item, label, depth + 1)); return; }
  if (record(value)) { for (const [key, item] of Object.entries(value)) { if (key.includes("\0")) throw new Error(`${label} has an invalid key.`); jsonValue(item, label, depth + 1); } return; }
  throw new Error(`${label} is not JSON.`);
}
function order(keys, label) {
  for (let index = 1; index < keys.length; index += 1) if (keys[index - 1] >= keys[index]) throw new Error(`Storage world ${label} are duplicated or not sorted.`);
}
function list(value, min, max, label) {
  if (!Array.isArray(value) || value.length < min || value.length > max) throw new Error(`Storage world ${label} must be a list of ${min} to ${max} items.`);
  return value;
}
function digest(value) { return typeof value === "string" && digestPattern.test(value); }
function record(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
function exact(value, keys, label) {
  if (Object.keys(value).sort().join("\0") !== [...keys].sort().join("\0")) throw new Error(`The ${label} has missing or unknown fields.`);
}
function freeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
