import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BOUNDARY_INVENTORY_LIMITS, sealBoundaryInventory } from '@thewrkr/worlds-contracts/boundary-inventory';
import { STORAGE_WORLD_LIMITS, selectStorageEngineProfile } from '@thewrkr/worlds-contracts/storage-world';
import { previewPrismaSchema, previewStorageSchema } from '@thewrkr/worlds-intake/storage/storage-schema-preview';
import { configFileKind, readConfigEntries } from '@thewrkr/worlds-intake/core/config-key-reader';

/**
 * Storage boundaries proved from committed source, for any language.
 *
 * A storage candidate is one data store the program reaches through the
 * environment: a variable the source reads (`os.Getenv("DATABASE_URL")`,
 * `process.env.REDIS_URL`, `${SPRING_DATASOURCE_URL}` in configuration) or one
 * a framework the repository depends on reads for it (ActiveRecord's
 * `DATABASE_URL`, Spring Boot's `SPRING_DATASOURCE_URL`, every Google Cloud
 * Storage client's `STORAGE_EMULATOR_HOST`). The engine behind a variable is
 * proved by its name (`POSTGRES_HOST`, `MONGO_URI`), by a connection string
 * the repository commits for it (`.env.example`, compose, application
 * properties, database.yml, a Prisma datasource), or, for a generic name such
 * as `DATABASE_URL`, by the one SQL driver the repository depends on. A store
 * whose engine cannot be proved, or whose connection string is written into
 * source with no variable to bind, is an inventory gap.
 *
 * Each candidate also carries the facts a storage world needs to run it, all
 * read from the same revision: the engine product and version the repository
 * declares (compose services, CI services, Dockerfiles), the host names its
 * committed connection strings and compose services use, the variables that
 * bind it and the role of each, the connection-string shape the program
 * expects, and the repository's own migrations with the tool that applies
 * them. A declared product or version with no pinned engine leaves the
 * candidate open, so it cannot be cut.
 */
export const STORAGE_CAPABILITIES = Object.freeze(['observe', 'seed']);
const sha = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
/** The identity of this discovery: its implementation and the golden vectors the suite runs it against. */
export const STORAGE_BOUNDARY_ADAPTER = Object.freeze({
  id: 'storage-discovery', version: '1',
  implementationDigest: sha(Buffer.concat([readFileSync(fileURLToPath(import.meta.url)), readFileSync(fileURLToPath(new URL("../../../worlds-contracts/src/storage-world.mjs", import.meta.url))), readFileSync(fileURLToPath(new URL("./storage-schema-preview.mjs", import.meta.url))), readFileSync(fileURLToPath(new URL("../core/config-key-reader.mjs", import.meta.url)))])),
  conformanceDigest: sha(readFileSync(fileURLToPath(new URL('./storage-boundary-discovery.vectors.json', import.meta.url)))),
});

const SOURCE_EXTENSIONS = ['.cjs', '.cs', '.ex', '.exs', '.go', '.groovy', '.java', '.js', '.jsx', '.kt', '.kts', '.mjs', '.php', '.py', '.rb', '.rs', '.scala', '.ts', '.tsx', '.erb'];
const CONFIG_FILE = /(?:^|\/)(?:\.env(?:\.[A-Za-z0-9_-]+)?|[^/]*\.(?:ya?ml|json|toml|ini|properties|conf|cfg)|Procfile|schema\.prisma|knexfile\.[cm]?[jt]s)$/u;
const MANIFEST = /(?:^|\/)(?:package\.json|requirements[^/]*\.txt|pyproject\.toml|Pipfile|setup\.py|setup\.cfg|go\.mod|pom\.xml|build\.gradle(?:\.kts)?|[^/]+\.csproj|Gemfile|Gemfile\.lock|composer\.json|Cargo\.toml)$/u;
const COMPOSE = /(?:^|\/)(?:docker-)?compose(?:\.[A-Za-z0-9_-]+)?\.ya?ml$/u;
const WORKFLOW = /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$|(?:^|\/)\.gitlab-ci\.ya?ml$|(?:^|\/)\.circleci\/config\.ya?ml$/u;
const DOCKERFILE = /(?:^|\/)(?:Dockerfile|Containerfile)(?:\.[A-Za-z0-9_-]+)?$|\.Dockerfile$/u;
const testPath = /(?:^|\/)(?:test|tests|__tests__|spec|specs|testdata|fixtures|examples?|docs?|vendor|node_modules|third_party|\.git)(?:\/|$)|(?:_test\.go|_test\.py|\.test\.[cm]?[jt]sx?|\.spec\.[cm]?[jt]sx?|Test\.java|Tests\.cs|_spec\.rb)$|(?:^|\/)test_[^/]*\.py$/u;
const commentLine = /^\s*(?:\/\/|#(?![{[])|\*|\/\*|--|;)/u;

/** Environment reads, across languages and configuration placeholders. Group 1 or 2 is the name. */
const ENV_READS = [
  /\b(?:os\.(?:Getenv|LookupEnv)|getenv|System\.getenv|Environment\.GetEnvironmentVariable|env::var(?:_os)?|std::env::var|os\.environ\.get|os\.getenv|ENV\.fetch|env)\s*\(\s*["'`]([A-Za-z_][A-Za-z0-9_]{0,127})["'`]/gu,
  /\b(?:os\.environ|ENV|\$_ENV|\$_SERVER|process\.env)\s*\[\s*["'`]([A-Za-z_][A-Za-z0-9_]{0,127})["'`]\s*\]/gu,
  /\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]{0,127})\b/gu,
  /\$\{([A-Z_][A-Z0-9_]{0,127})(?::[^}]*)?\}/gu,
];
const CONFIG_PLACEHOLDER_ONLY = new Set([3]);

/** Engines a variable name proves on its own, and the role it plays in the binding. */
const NAMED_ENGINES = [
  ['postgres', /^(?:PG(?:HOST|PORT|USER|PASSWORD|DATABASE)|POSTGRES(?:QL)?_[A-Z0-9_]+|[A-Z0-9_]*_(?:PG|POSTGRES(?:QL)?)_(?:URL|URI|DSN|HOST))$/u],
  ['mysql', /^(?:MYSQL|MARIADB)_[A-Z0-9_]+$|^[A-Z0-9_]*_MYSQL_(?:URL|URI|DSN|HOST)$/u],
  ['redis', /^(?:REDIS|VALKEY)(?:_[A-Z0-9_]+)?$|^[A-Z0-9_]*_REDIS_(?:URL|URI|HOST|ADDR)$/u],
  ['mongodb', /^MONGO(?:DB)?(?:_[A-Z0-9_]+)?$|^[A-Z0-9_]*_MONGO(?:DB)?_(?:URL|URI|HOST)$/u],
  ['rabbitmq', /^(?:AMQP|RABBITMQ|RABBIT|CLOUDAMQP)(?:_[A-Z0-9_]+)?$/u],
  ['kafka', /^KAFKA_(?:BROKERS?|BOOTSTRAP_SERVERS?|BOOTSTRAP|URL|HOST|ADDR(?:ESS)?)$/u],
  ['s3', /^(?:S3_(?:ENDPOINT|URL|ENDPOINT_URL|HOST)|AWS_ENDPOINT_URL(?:_S3)?|AWS_S3_ENDPOINT(?:_URL)?|MINIO_(?:ENDPOINT|URL|HOST))$/u],
  ['gcs', /^(?:STORAGE_EMULATOR_HOST|GCS_(?:ENDPOINT|EMULATOR_HOST|URL))$/u],
  ['sqlite', /^SQLITE_[A-Z0-9_]+$/u],
];
const GENERIC_SQL = /^(?:DATABASE_URL|DATABASE_URI|DATABASE_DSN|DB_URL|DB_URI|DB_DSN|DB_CONNECTION(?:_STRING)?|DB_HOST|DB_PORT|DB_USER(?:NAME)?|DB_PASS(?:WORD)?|DB_NAME|DB_DATABASE|DATABASE_HOST|DATABASE_PORT|DATABASE_USER(?:NAME)?|DATABASE_PASSWORD|DATABASE_NAME|JDBC_DATABASE_URL|SPRING_DATASOURCE_(?:URL|USERNAME|PASSWORD)|SQLALCHEMY_DATABASE_UR[IL]|ConnectionStrings__[A-Za-z0-9_]+)$/u;
const ROLE_PATTERNS = [
  ['user', /(?:^|_)(?:USER|USERNAME|UID)$/u], ['password', /(?:^|_)(?:PASSWORD|PASS|PWD)$/u], ['port', /(?:^|_)PORT$/u],
  ['database', /(?:^|_)(?:DB|DATABASE|NAME|DBNAME)$|^PGDATABASE$/u], ['host', /(?:^|_)(?:HOST|HOSTNAME|ADDR|ADDRESS|SERVER|EMULATOR_HOST)$|^PGHOST$/u],
  ['brokers', /(?:^|_)(?:BROKERS?|BOOTSTRAP_SERVERS?|BOOTSTRAP)$/u],
];
const PRIMARY_ROLES = ['dsn', 'brokers', 'host'];

/** Driver and framework dependencies, by engine. Matched as quoted names or manifest tokens. */
const DRIVERS = {
  postgres: ['pg', 'postgres', 'pg-promise', 'psycopg2', 'psycopg2-binary', 'psycopg', 'psycopg-binary', 'asyncpg', 'github.com/lib/pq', 'github.com/jackc/pgx', 'github.com/jackc/pgx/v5', 'gorm.io/driver/postgres', 'org.postgresql', 'Npgsql', 'Npgsql.EntityFrameworkCore.PostgreSQL', 'tokio-postgres', 'postgresql'],
  mysql: ['mysql', 'mysql2', 'PyMySQL', 'pymysql', 'mysqlclient', 'aiomysql', 'github.com/go-sql-driver/mysql', 'gorm.io/driver/mysql', 'mysql-connector-java', 'mysql-connector-j', 'mariadb-java-client', 'MySqlConnector', 'MySql.Data', 'Pomelo.EntityFrameworkCore.MySql', 'trilogy', 'mariadb'],
  sqlite: ['sqlite3', 'better-sqlite3', 'github.com/mattn/go-sqlite3', 'modernc.org/sqlite', 'sqlite-jdbc', 'Microsoft.Data.Sqlite', 'rusqlite', 'aiosqlite'],
  redis: ['redis', 'ioredis', 'github.com/redis/go-redis/v9', 'github.com/go-redis/redis/v8', 'github.com/go-redis/redis', 'github.com/gomodule/redigo', 'jedis', 'lettuce-core', 'spring-boot-starter-data-redis', 'StackExchange.Redis', 'predis/predis'],
  mongodb: ['mongodb', 'mongoose', 'pymongo', 'motor', 'go.mongodb.org/mongo-driver', 'mongodb-driver-sync', 'spring-boot-starter-data-mongodb', 'MongoDB.Driver', 'mongo', 'mongoid'],
  kafka: ['kafkajs', 'node-rdkafka', 'kafka-python', 'confluent-kafka', 'aiokafka', 'github.com/segmentio/kafka-go', 'github.com/IBM/sarama', 'github.com/Shopify/sarama', 'github.com/confluentinc/confluent-kafka-go', 'kafka-clients', 'spring-kafka', 'Confluent.Kafka', 'ruby-kafka', 'rdkafka'],
  rabbitmq: ['amqplib', 'amqp-connection-manager', 'pika', 'aio-pika', 'github.com/rabbitmq/amqp091-go', 'github.com/streadway/amqp', 'amqp-client', 'spring-boot-starter-amqp', 'RabbitMQ.Client', 'bunny', 'php-amqplib/php-amqplib'],
  s3: ['@aws-sdk/client-s3', 'boto3', 'github.com/aws/aws-sdk-go-v2/service/s3', 'AWSSDK.S3', 'aws-sdk-s3', 'minio', 'github.com/minio/minio-go/v7'],
  gcs: ['@google-cloud/storage', 'google-cloud-storage', 'cloud.google.com/go/storage', 'Google.Cloud.Storage.V1'],
};
const DRIVER_PATTERNS = Object.entries(DRIVERS).flatMap(([engine, names]) => names.map(name => [engine, name,
  new RegExp(`(?:^|["'\\s<>(=/:])${name.replace(/[.*+?^${}()|[\]\\/]/gu, '\\$&')}(?=$|["'\\s<>@=~!;,:)\\[]|/v[0-9]|\\.(?:[0-9]|$))`, 'u')]));
/** Variables a framework the repository depends on reads without the source naming them. */
const IMPLICIT_BINDINGS = [
  { engine: 'gcs', env: 'STORAGE_EMULATOR_HOST', role: 'host', drivers: DRIVERS.gcs, detail: 'Every Google Cloud Storage client reads STORAGE_EMULATOR_HOST.' },
];
/** Connection-string literals: the engine their scheme proves. */
const DSN_LITERAL = /(?<scheme>postgres(?:ql)?(?:\+[a-z0-9]+)?|mysql(?:\+[a-z0-9]+)?|mariadb(?:\+[a-z0-9]+)?|redis|rediss|mongodb(?:\+srv)?|amqps?|sqlite(?:\+[a-z0-9]+)?|jdbc:(?:postgresql|mysql|mariadb|sqlite))(?<sep>:\/\/)(?<rest>[^\s"'`,;)]*)/gu;
const SCHEME_ENGINES = { postgres: 'postgres', postgresql: 'postgres', mysql: 'mysql', mariadb: 'mysql', redis: 'redis', rediss: 'redis', mongodb: 'mongodb', 'mongodb+srv': 'mongodb', amqp: 'rabbitmq', amqps: 'rabbitmq', sqlite: 'sqlite' };
/** Image names a repository declares an engine by, and the product each is. */
const IMAGE_PRODUCTS = [
  [/^(?:postgres|postgresql)$/u, 'postgres', 'postgres'], [/^postgis$/u, 'postgres', 'postgis'], [/^(?:timescaledb|timescaledb-ha)$/u, 'postgres', 'timescaledb'],
  [/^mysql(?:-server)?$/u, 'mysql', 'mysql'], [/^mariadb$/u, 'mysql', 'mariadb'], [/^percona(?:-server)?$/u, 'mysql', 'percona'],
  [/^redis$/u, 'redis', 'redis'], [/^redis-stack(?:-server)?$/u, 'redis', 'redis-stack'], [/^valkey$/u, 'redis', 'valkey'], [/^(?:keydb|dragonfly)$/u, 'redis', 'keydb'],
  [/^(?:mongo|mongodb|mongodb-community-server)$/u, 'mongodb', 'mongodb'],
  [/^minio$/u, 's3', 'minio'], [/^localstack$/u, 's3', 'localstack'], [/^fake-gcs-server$/u, 'gcs', 'fake-gcs-server'],
  [/^(?:kafka|cp-kafka|cp-server)$/u, 'kafka', 'kafka'], [/^redpanda$/u, 'kafka', 'redpanda'], [/^rabbitmq$/u, 'rabbitmq', 'rabbitmq'],
];
/** The product line a tag names, when the image's tags follow the product's own versions. */
const VERSIONED_IMAGES = new Set(['postgres', 'postgresql', 'mysql', 'mariadb', 'redis', 'mongo', 'mongodb', 'rabbitmq', 'kafka', 'redpanda', 'fake-gcs-server', 'minio', 'valkey']);

/**
 * Scan committed source at one revision. Returns candidate and gap bodies in
 * the shape `sealBoundaryInventory` accepts, and the facts a storage world
 * needs for each candidate, keyed by `engine dsnEnv`.
 */
export function discoverStorageBoundaryCandidates({ repository, revision, roots = [''], files } = {}) {
  if (typeof repository !== 'string' || !repository || typeof revision !== 'string' || !/^[a-f0-9]{40,64}$/u.test(revision)) throw new Error('Storage discovery needs a repository and an exact revision');
  if (!Array.isArray(roots) || !roots.length || roots.some(root => typeof root !== 'string' || root.startsWith('/') || root.split('/').includes('..'))) throw new Error('Storage discovery roots must be repository-relative');
  const tracked = files ?? execFileSync('git', ['-C', repository, 'ls-tree', '-r', '--name-only', '-z', revision], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
  const inRoots = path => roots.some(root => root === '' || path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`));
  const scoped = tracked.filter(path => inRoots(path) && !testPath.test(path));
  // Every file discovery may read, fetched from the pinned revision in one batch.
  const cache = readBatch(repository, revision, scoped.filter(path => !/[\n\r]/u.test(path) && (SOURCE_EXTENSIONS.some(extension => path.endsWith(extension)) || CONFIG_FILE.test(path) || MANIFEST.test(path) || COMPOSE.test(path) || WORKFLOW.test(path) || DOCKERFILE.test(path) || path.endsWith('.sql') || path === 'bin/rails' || /(?:^|\/)manage\.py$/u.test(path) || configFileKind(path) !== null)));
  const read = path => cache.get(path) ?? null;
  const anchorOf = (path, line) => ({ path, startLine: line, endLine: line, sourceDigest: sha(read(path).bytes) });
  const gaps = [];
  const gap = (code, detail, anchor) => { if (gaps.length < BOUNDARY_INVENTORY_LIMITS.gaps && !gaps.some(item => item.code === code && item.anchors[0]?.path === anchor?.path && item.anchors[0]?.startLine === anchor?.startLine)) gaps.push({ code, detail, anchors: anchor ? [anchor] : [] }); };

  // Variables read, with every line that reads them.
  const reads = new Map();
  const addRead = (name, anchor) => { const entry = reads.get(name) ?? new Map(); entry.set(`${anchor.path}:${anchor.startLine}`, anchor); reads.set(name, entry); };
  const lines = path => read(path)?.text.split(/\r?\n/u) ?? [];
  for (const path of scoped) {
    const source = SOURCE_EXTENSIONS.some(extension => path.endsWith(extension)), config = CONFIG_FILE.test(path) && !COMPOSE.test(path);
    if (!source && !config) continue;
    if (!read(path)) continue;
    lines(path).forEach((line, index) => {
      if (line.length > 4096 || (source && commentLine.test(line))) return;
      ENV_READS.forEach((pattern, which) => {
        if (CONFIG_PLACEHOLDER_ONLY.has(which) && !config) return;
        for (const match of line.matchAll(pattern)) addRead(match[1], anchorOf(path, index + 1));
      });
    });
  }

  // Connection strings the repository commits, by the variable that holds them when one does.
  const literals = [];
  const assignment = /^\s*(?:-\s*)?(?:export\s+)?["']?([A-Za-z_][A-Za-z0-9_.-]{0,127})["']?\s*[:=]\s*["']?/u;
  // `spring.datasource.url` in properties is the variable SPRING_DATASOURCE_URL under relaxed binding.
  const keyOf = line => { const key = assignment.exec(line)?.[1] ?? null; return key && key.includes('.') ? key.toUpperCase().replace(/[.-]/gu, '_') : key; };
  // Committed example values, by variable, from the shared configuration reader
  // (dotenv files, compose environments, Spring properties, appsettings, …);
  // example and sample dotenv files are read as dotenv too, because that is
  // where repositories commit the shape of their connection strings.
  const examples = new Map();
  for (const path of scoped) {
    const kind = configFileKind(path) ?? (/(?:^|\/)\.env\.(?:example|sample|template|dist)$/u.test(path) ? 'dotenv' : null);
    if (!kind || !read(path)) continue;
    for (const entry of readConfigEntries({ path, text: read(path).text, kind })) {
      if (entry.placeholder) continue;
      const key = entry.keyKind === 'property' ? entry.key.toUpperCase().replace(/[.:-]/gu, '_') : entry.key;
      if (!examples.has(key) && entry.value.length <= 512) examples.set(key, entry.value);
    }
  }
  for (const path of scoped) {
    if (!read(path) || !(CONFIG_FILE.test(path) || COMPOSE.test(path) || SOURCE_EXTENSIONS.some(extension => path.endsWith(extension)))) continue;
    lines(path).forEach((line, index) => {
      if (line.length > 4096) return;
      for (const match of line.matchAll(DSN_LITERAL)) {
        const scheme = match.groups.scheme.replace(/^jdbc:/u, '');
        const engine = SCHEME_ENGINES[scheme.split('+')[0]];
        if (!engine) continue;
        // In program source a connection string is a literal unless it is the default of an environment read on the same line.
        const source = SOURCE_EXTENSIONS.some(extension => path.endsWith(extension)) && !path.endsWith('.erb');
        if (source && ENV_READS.some(pattern => new RegExp(pattern.source, 'u').test(line))) continue;
        literals.push({ engine, scheme: match.groups.scheme, value: match[0], key: source ? null : keyOf(line), anchor: anchorOf(path, index + 1), source });
      }
    });
  }

  // Declared engines: compose and CI services, Dockerfile bases.
  const declarations = [];
  const imageLine = /^\s*(?:-\s*)?(?:image:\s*|FROM\s+(?:--platform=\S+\s+)?)["']?([A-Za-z0-9._/-]+(?::[A-Za-z0-9._-]+)?)(?:@sha256:[a-f0-9]{64})?["']?/u;
  const services = new Map();
  for (const path of scoped.filter(path => COMPOSE.test(path) || WORKFLOW.test(path) || DOCKERFILE.test(path))) {
    const keys = [];
    lines(path).forEach((line, index) => {
      // The service an image belongs to is the key one level above its `image:` line.
      const key = /^(\s*)([A-Za-z0-9][A-Za-z0-9_.-]{0,62}):\s*$/u.exec(line);
      if (key) { while (keys.length && keys[keys.length - 1].indent >= key[1].length) keys.pop(); keys.push({ indent: key[1].length, name: key[2] }); }
      const indent = /^\s*/u.exec(line)[0].length;
      const service = [...keys].reverse().find(item => item.indent < indent)?.name ?? null;
      const match = imageLine.exec(line);
      if (!match || (DOCKERFILE.test(path) !== /^\s*FROM\s/u.test(line))) return;
      const [name, tag = null] = match[1].split(':');
      const short = name.split('/').pop().toLowerCase();
      const product = IMAGE_PRODUCTS.find(([pattern]) => pattern.test(short));
      if (!product) return;
      const version = tag && VERSIONED_IMAGES.has(short) ? (/^v?([0-9]+(?:\.[0-9]+){0,2})/u.exec(tag)?.[1] ?? null) : null;
      const declaration = { engine: product[1], product: product[2], version, anchor: anchorOf(path, index + 1), service: COMPOSE.test(path) || WORKFLOW.test(path) ? service : null };
      declarations.push(declaration);
      if (declaration.service) services.set(declaration.service, declaration.engine);
    });
  }

  // Drivers and frameworks the repository depends on.
  const drivers = new Map();
  for (const path of scoped.filter(path => MANIFEST.test(path))) {
    lines(path).forEach((line, index) => {
      for (const [engine, name, pattern] of DRIVER_PATTERNS) {
        if (pattern.test(line)
          && !(path.endsWith('go.mod') && !line.includes(name.includes('/') ? name : `/${name}`))) {
          const entry = drivers.get(engine) ?? []; entry.push({ name, anchor: anchorOf(path, index + 1) }); drivers.set(engine, entry);
        }
      }
    });
  }
  // Framework configuration that names an engine: Prisma datasources, Rails database.yml, Django settings, knexfiles, Spring properties.
  const frameworkEngines = [];
  for (const path of scoped) {
    if (!read(path)) continue;
    const text = read(path).text;
    if (/schema\.prisma$/u.test(path)) {
      const provider = /datasource\s+\w+\s*\{[^}]*provider\s*=\s*"(postgresql|postgres|mysql|sqlite|mongodb)"[^}]*\}/su.exec(text);
      const url = /datasource\s+\w+\s*\{[^}]*url\s*=\s*env\("([A-Za-z_][A-Za-z0-9_]*)"\)/su.exec(text);
      if (provider) frameworkEngines.push({ engine: provider[1] === 'postgresql' ? 'postgres' : provider[1], env: url?.[1] ?? null, framework: 'prisma', anchor: anchorOf(path, lineOf(text, provider.index)) });
    }
    if (/(?:^|\/)config\/database\.ya?ml$/u.test(path)) {
      const adapter = /^\s*adapter:\s*(postgresql|postgis|mysql2|trilogy|sqlite3)\s*$/mu.exec(text);
      if (adapter) frameworkEngines.push({ engine: { postgresql: 'postgres', postgis: 'postgres', mysql2: 'mysql', trilogy: 'mysql', sqlite3: 'sqlite' }[adapter[1]], env: 'DATABASE_URL', framework: 'rails', anchor: anchorOf(path, lineOf(text, adapter.index)) });
    }
    if (path.endsWith('.py')) {
      const django = /["']ENGINE["']\s*:\s*["']django\.db\.backends\.(postgresql|postgresql_psycopg2|mysql|sqlite3)["']/u.exec(text);
      if (django) frameworkEngines.push({ engine: { postgresql: 'postgres', postgresql_psycopg2: 'postgres', mysql: 'mysql', sqlite3: 'sqlite' }[django[1]], env: null, framework: 'django', anchor: anchorOf(path, lineOf(text, django.index)) });
    }
    if (/(?:^|\/)knexfile\.[cm]?[jt]s$/u.test(path)) {
      const client = /client\s*:\s*["'](pg|postgres|postgresql|mysql2?|sqlite3|better-sqlite3)["']/u.exec(text);
      if (client) frameworkEngines.push({ engine: /^(?:pg|postgres|postgresql)$/u.test(client[1]) ? 'postgres' : client[1].startsWith('mysql') ? 'mysql' : 'sqlite', env: null, framework: 'knex', anchor: anchorOf(path, lineOf(text, client.index)) });
    }
    if (/(?:^|\/)application(?:-[a-z]+)?\.(?:properties|ya?ml)$/u.test(path)) {
      const datasource = /spring\.datasource\.url\s*[=:]\s*(?:\$\{[A-Z_]+:)?jdbc:(postgresql|mysql|mariadb|sqlite)|^\s*url:\s*(?:\$\{[A-Z_]+:)?jdbc:(postgresql|mysql|mariadb|sqlite)/mu.exec(text);
      if (datasource) frameworkEngines.push({ engine: { postgresql: 'postgres', mysql: 'mysql', mariadb: 'mysql', sqlite: 'sqlite' }[datasource[1] ?? datasource[2]], env: 'SPRING_DATASOURCE_URL', framework: 'spring', anchor: anchorOf(path, lineOf(text, datasource.index)) });
    }
  }
  // Rails and Spring Boot read their datasource variables without the source naming them.
  for (const item of frameworkEngines) if (item.env && ['rails', 'spring'].includes(item.framework) && !reads.has(item.env)) addRead(item.env, item.anchor);
  if (frameworkEngines.some(item => item.framework === 'spring')) for (const name of ['SPRING_DATASOURCE_USERNAME', 'SPRING_DATASOURCE_PASSWORD']) if (!reads.has(name)) addRead(name, frameworkEngines.find(item => item.framework === 'spring').anchor);
  for (const implicit of IMPLICIT_BINDINGS) {
    const found = drivers.get(implicit.engine);
    if (found?.length && !reads.has(implicit.env)) addRead(implicit.env, found[0].anchor);
  }

  // Group the variables into bindings, one per engine store. Generic database
  // variables form one family per convention, and the family's engine is
  // proved once from all of its members' evidence.
  const groups = new Map();
  const sqlDrivers = ['postgres', 'mysql', 'sqlite'].filter(engine => drivers.has(engine));
  const familyOf = name => name.startsWith('SPRING_DATASOURCE') ? 'spring' : name.startsWith('ConnectionStrings__') ? `dotnet:${name}` : name.startsWith('SQLALCHEMY') || name.startsWith('JDBC') ? `single:${name}` : 'database';
  const generic = new Map();
  for (const [name, anchors] of reads) {
    const named = NAMED_ENGINES.find(([, pattern]) => pattern.test(name))?.[0] ?? null;
    if (named) {
      const key = `${named} ${named}:${prefixOf(name)}`;
      const group = groups.get(key) ?? { engine: named, family: `${named}:${prefixOf(name)}`, vars: new Map() };
      group.vars.set(name, anchors); groups.set(key, group);
    } else if (GENERIC_SQL.test(name)) {
      const family = familyOf(name);
      const members = generic.get(family) ?? new Map();
      members.set(name, anchors); generic.set(family, members);
    }
  }
  for (const [family, members] of generic) {
    const names = [...members.keys()];
    const bound = literals.filter(item => names.includes(item.key)).map(item => item.engine);
    const spring = family === 'spring' ? frameworkEngines.filter(item => item.framework === 'spring').map(item => item.engine) : [];
    const framework = frameworkEngines.filter(item => item.env === null || names.includes(item.env)).map(item => item.engine);
    let engine = null, conflict = false;
    for (const evidence of [bound, spring, framework]) { const unique = [...new Set(evidence)]; if (unique.length === 1) { engine = unique[0]; break; } if (unique.length > 1) { conflict = true; break; } }
    if (!engine && !conflict && sqlDrivers.length === 1) engine = sqlDrivers[0];
    if (!engine) { gap('storage-engine-unproven', `The data store behind ${names.sort().join(', ')} could not be proved: no committed connection string, framework setting or single SQL driver names its engine.`, [...members.values()][0].values().next().value); continue; }
    const key = `${engine} ${family}`;
    const group = groups.get(key) ?? { engine, family, vars: new Map() };
    for (const [name, anchors] of members) group.vars.set(name, anchors);
    groups.set(key, group);
  }

  const candidates = [], facts = {};
  const assigned = new Set();
  for (const group of [...groups.values()].sort((left, right) => compare(`${left.engine} ${left.family}`, `${right.engine} ${right.family}`))) {
    const roles = [...group.vars.keys()].sort().map(name => ({ env: name, role: roleOf(name, group.engine) }));
    const primary = PRIMARY_ROLES.map(role => roles.filter(item => item.role === role)).find(items => items.length)?.[0];
    if (!primary) { gap('storage-binding-incomplete', `The program reads ${roles.map(item => item.env).join(', ')} for ${group.engine}, but no variable carries its address.`, [...group.vars.values()][0].values().next().value); continue; }
    const anchors = [...new Map(roles.flatMap(item => [...group.vars.get(item.env).values()]).map(anchor => [`${anchor.path}:${anchor.startLine}`, anchor])).values()]
      .sort((left, right) => compare(left.path, right.path) || left.startLine - right.startLine).slice(0, BOUNDARY_INVENTORY_LIMITS.anchors);
    const declared = declarations.filter(item => item.engine === group.engine);
    const openFindings = [];
    const products = [...new Set(declared.map(item => item.product))];
    const versions = [...new Set(declared.filter(item => item.version).map(item => lineKey(item.version)))];
    let declaration = null;
    if (products.length > 1) openFindings.push({ code: 'storage-product-conflict', detail: `The repository declares ${products.join(' and ')} for this ${group.engine} store.` });
    else if (versions.length > 1) openFindings.push({ code: 'storage-version-conflict', detail: `The repository declares ${group.engine} versions ${versions.join(' and ')}.` });
    else if (declared.length) declaration = { product: products[0] === defaultProductFor(group.engine) ? null : products[0], version: declared.find(item => item.version)?.version ?? null };
    const selected = openFindings.length ? null : selectStorageEngineProfile(group.engine, declaration);
    if (!openFindings.length && !selected) openFindings.push({ code: 'storage-engine-unpinned', detail: `No pinned engine runs ${declaration?.product ?? group.engine}${declaration?.version ? ` ${declaration.version}` : ''}, the version the repository declares.` });
    const sources = literals.filter(item => item.engine === group.engine && (item.key === null || group.vars.has(item.key) || !reads.has(item.key)));
    const template = templateFor(group, primary, literals.filter(item => item.key === primary.env), drivers, frameworkEngines, examples.get(primary.env) ?? null);
    const hosts = [...new Set([...sources.map(item => hostOf(item.value)).filter(Boolean), ...declared.map(item => item.service).filter(Boolean)])].filter(host => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u.test(host) && !['localhost', 'host.docker.internal'].includes(host)).sort().slice(0, STORAGE_WORLD_LIMITS.aliases - 1);
    const database = sources.map(item => databaseOf(item.value, group.engine)).find(Boolean) ?? 'app';
    const coordinate = { kind: 'storage', engine: group.engine, dsnEnv: primary.env };
    candidates.push({ tier: 'storage', coordinate, anchors, operations: ['*'], capabilities: [...STORAGE_CAPABILITIES], completeness: openFindings.length ? 'open' : 'exact', openFindings });
    facts[`${group.engine} ${primary.env}`] = { engine: group.engine, dsnEnv: primary.env, declared: declaration ?? (declared.length && !openFindings.length ? { product: null, version: null } : null), declarations: declared.map(item => ({ product: item.product, version: item.version, path: item.anchor.path, line: item.anchor.startLine, service: item.service })), roles, template, hosts, database, framework: frameworkEngines.find(item => item.engine === group.engine)?.framework ?? null };
    assigned.add(group.engine);
  }
  // Connection strings written into source, with no variable to bind them.
  for (const literal of literals.filter(item => item.source && item.key === null)) gap('storage-dsn-literal', `The source connects to ${literal.engine} with a connection string written into it; a storage world binds engines through the environment, so this store cannot be cut.`, literal.anchor);
  for (const [engine, found] of drivers) if (!assigned.has(engine) && !(engine === 'sqlite' && assigned.has('sqlite'))) gap('storage-dsn-unproven', `The repository depends on ${found[0].name} for ${engine}, but no environment variable it reads proves where that store is.`, found[0].anchor);
  if (candidates.length > STORAGE_WORLD_LIMITS.cuts * 4) throw new Error(`Storage discovery found ${candidates.length} stores, more than one inventory can carry`);
  const migrations = discoverMigrations({ scoped, read, lines, anchorOf });
  const prisma = scoped.find(path => /(?:^|\/)schema\.prisma$/u.test(path));
  for (const fact of Object.values(facts)) {
    const sql = ['postgres', 'mysql', 'sqlite'].includes(fact.engine);
    fact.migrations = sql ? migrations.find(item => item.engines === null || item.engines.includes(fact.engine)) ?? null : null;
    // What the migrations build, read statically, so a seed author knows the tables; the engine's own report is what seeds are checked against.
    fact.preview = !sql ? { kind: 'schemaless' } : fact.migrations ? previewStorageSchema(fact.migrations, read) : prisma && read(prisma) ? previewPrismaSchema(read(prisma).text) : null;
  }
  for (const unsupported of migrations.unsupported) gap('storage-migrations-unsupported', `The repository migrates its schema with ${unsupported.tool}, which a storage world cannot run yet; its engine starts with an empty schema.`, unsupported.anchor);
  return { candidates, gaps, facts };
}

/** A standalone sealed storage inventory for one entry point. */
export function discoverStorageBoundaryInventory({ repository, revision, entry, roots, files, repositoryName } = {}) {
  const { candidates, gaps } = discoverStorageBoundaryCandidates({ repository, revision, roots, files });
  return sealBoundaryInventory({ source: { repository: repositoryName ?? repository, revision }, entry, adapter: STORAGE_BOUNDARY_ADAPTER, candidates, gaps });
}

/**
 * The repository's own migrations, with the tool that applies them, in the
 * order the tool applies them. Tools that run inside the application image
 * (alembic, Django, Rails, knex) use the image's own installation; Flyway and
 * Liquibase run from their pinned images; plain SQL migration formats (Prisma
 * migrations, golang-migrate, goose, dbmate, diesel, sqlx, schema files) are
 * applied by the engine's own client, statement section by section.
 */
function discoverMigrations({ scoped, read, lines, anchorOf }) {
  const found = [];
  const unsupported = [];
  const filesUnder = (pattern, extra = () => true) => scoped.filter(path => pattern.test(path) && extra(path)).sort(naturalCompare);
  const entry = (tool, applier, files, extra = {}) => { if (files.length) found.push({ tool, applier, files, engines: null, ...extra }); };
  const flyway = filesUnder(/(?:^|\/)db\/migration\/V[0-9]+(?:[._][0-9]+)*__[^/]+\.sql$/u);
  entry('flyway', 'tool-image', flyway.sort((left, right) => versionCompare(flywayVersion(left), flywayVersion(right))), { location: flyway[0]?.slice(0, flyway[0].lastIndexOf('/')) });
  const liquibase = filesUnder(/(?:^|\/)db\/changelog\/db\.changelog-master\.(?:ya?ml|xml|sql|json)$/u);
  entry('liquibase', 'tool-image', liquibase.slice(0, 1), { location: liquibase[0] });
  for (const ini of filesUnder(/(?:^|\/)alembic\.ini$/u)) {
    const text = read(ini)?.text ?? '';
    const location = /^\s*script_location\s*=\s*(\S+)/mu.exec(text)?.[1]?.replace(/^%\(here\)s\//u, '') ?? 'alembic';
    const base = ini.includes('/') ? `${ini.slice(0, ini.lastIndexOf('/'))}/` : '';
    entry('alembic', 'application-image', [ini, ...filesUnder(new RegExp(`^${escape(base + location)}/(?:env\\.py|versions/[^/]+\\.py)$`, 'u'))], { directory: base.replace(/\/$/u, '') || '.', command: ['alembic', 'upgrade', 'head'] });
  }
  const manage = filesUnder(/(?:^|\/)manage\.py$/u)[0];
  if (manage) entry('django', 'application-image', [manage, ...filesUnder(/(?:^|\/)migrations\/[0-9]{4}_[^/]+\.py$/u)].filter((_, index, all) => all.length > 1), { directory: manage.includes('/') ? manage.slice(0, manage.lastIndexOf('/')) : '.', command: ['python', 'manage.py', 'migrate', '--noinput'] });
  const railsMigrations = filesUnder(/^db\/migrate\/[0-9]+_[^/]+\.rb$/u), railsSchema = filesUnder(/^db\/schema\.rb$/u);
  if (scoped.includes('bin/rails') && (railsMigrations.length || railsSchema.length)) entry('rails', 'application-image', [...railsMigrations, ...railsSchema], { directory: '.', command: railsMigrations.length ? ['bin/rails', 'db:migrate'] : ['bin/rails', 'db:schema:load'] });
  const knexfile = filesUnder(/(?:^|\/)knexfile\.[cm]?[jt]s$/u)[0];
  if (knexfile) {
    const directory = knexfile.includes('/') ? knexfile.slice(0, knexfile.lastIndexOf('/')) : '.';
    const migrationsDirectory = /migrations\s*:\s*\{[^}]*directory\s*:\s*["']([^"']+)["']/su.exec(read(knexfile)?.text ?? '')?.[1]?.replace(/^\.\//u, '') ?? 'migrations';
    entry('knex', 'application-image', [knexfile, ...filesUnder(new RegExp(`^${escape(directory === '.' ? '' : `${directory}/`)}${escape(migrationsDirectory)}/[^/]+\\.[cm]?[jt]s$`, 'u'))].filter((_, index, all) => all.length > 1), { directory, command: ['node_modules/.bin/knex', 'migrate:latest', '--knexfile', knexfile.slice(directory === '.' ? 0 : directory.length + 1)] });
  }
  entry('prisma', 'engine-client', filesUnder(/(?:^|\/)prisma\/migrations\/[^/]+\/migration\.sql$/u));
  entry('golang-migrate', 'engine-client', filesUnder(/(?:^|\/)(?:db\/)?migrations?\/[0-9]+_[^/]+\.up\.sql$/u));
  const sqlMigrations = filesUnder(/(?:^|\/)(?:db\/)?migrations?\/[^/]+\.sql$/u, path => !path.endsWith('.down.sql') && !path.endsWith('.up.sql'));
  entry('goose', 'engine-client', sqlMigrations.filter(path => /--\s*\+goose\s+Up/iu.test(read(path)?.text ?? '')));
  entry('dbmate', 'engine-client', sqlMigrations.filter(path => /--\s*migrate:up/iu.test(read(path)?.text ?? '')));
  entry('diesel', 'engine-client', filesUnder(/(?:^|\/)migrations\/[0-9][0-9_-]*_[^/]+\/up\.sql$/u));
  entry('sql-files', 'engine-client', [...filesUnder(/(?:^|\/)(?:db\/|sql\/)?(?:schema|init|structure)\.sql$/u), ...filesUnder(/(?:^|\/)docker-entrypoint-initdb\.d\/[^/]+\.sql$/u)]);
  const ormMarkers = [[/(?:^|\/)Migrations\/[0-9]+_[^/]+\.cs$/u, 'Entity Framework Core migrations'], [/(?:^|\/)(?:src\/)?migrations?\/[0-9]+-[^/]+\.[cm]?[jt]s$/u, 'TypeORM or Sequelize migrations'], [/(?:^|\/)ormconfig\.[a-z]+$/u, 'TypeORM']];
  if (!found.length) for (const [pattern, tool] of ormMarkers) { const path = scoped.find(item => pattern.test(item)); if (path && read(path)) { unsupported.push({ tool, anchor: anchorOf(path, 1) }); break; } }
  const result = found.slice(0, 1).map(item => ({ ...item, digest: sha(Buffer.from(JSON.stringify(item.files.map(path => [path, sha(read(path)?.bytes ?? Buffer.alloc(0))])))) }));
  result.unsupported = unsupported;
  return result;
}

/** Reads files at one revision through a single `git cat-file --batch`; binary or oversized files read as null. */
function readBatch(repository, revision, paths) {
  const result = new Map();
  if (!paths.length) return result;
  const output = execFileSync('git', ['-C', repository, 'cat-file', '--batch'], { input: paths.map(path => `${revision}:${path}`).join('\n') + '\n', maxBuffer: 256 * 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'] });
  let offset = 0;
  for (const path of paths) {
    const end = output.indexOf(10, offset);
    const header = output.subarray(offset, end).toString('utf8');
    offset = end + 1;
    const match = /^[0-9a-f]+ blob ([0-9]+)$/u.exec(header);
    if (!match) continue;
    const size = Number(match[1]);
    const bytes = output.subarray(offset, offset + size);
    offset += size + 1;
    if (size <= 8 * 1024 * 1024 && !bytes.includes(0)) result.set(path, { bytes: Buffer.from(bytes), text: bytes.toString('utf8') });
  }
  return result;
}
function roleOf(name, engine) {
  if (/(?:URL|URI|DSN|CONNECTION(?:_STRING)?)$/u.test(name) || name.startsWith('ConnectionStrings__') || (engine === 'redis' && name === 'REDIS') || (engine === 'sqlite' && /(?:PATH|FILE)$/u.test(name))) return 'dsn';
  if (engine === 's3' && /ENDPOINT/u.test(name)) return 'dsn';
  if (engine === 'gcs' && name === 'STORAGE_EMULATOR_HOST') return 'host';
  return ROLE_PATTERNS.find(([, pattern]) => pattern.test(name))?.[0] ?? 'other';
}
function prefixOf(name) { return /^PG[A-Z]+$/u.test(name) ? 'PG' : name.replace(/_(?:URL|URI|DSN|HOST|HOSTNAME|PORT|USER|USERNAME|PASSWORD|PASS|PWD|DB|DATABASE|NAME|DBNAME|ADDR|ADDRESS|SERVER|ENDPOINT|ENDPOINT_URL|BROKERS?|BOOTSTRAP_SERVERS?|PATH|FILE)$/u, ''); }
function defaultProductFor(engine) { return { postgres: 'postgres', mysql: 'mysql', redis: 'redis', mongodb: 'mongodb', rabbitmq: 'rabbitmq', kafka: 'kafka', sqlite: 'sqlite', s3: null, gcs: null }[engine]; }
function lineKey(version) { return version.split('.').slice(0, 2).join('.'); }

/**
 * The shape of the value bound to the primary variable: a URL with its scheme
 * and query kept from the committed example, Go's MySQL DSN, a JDBC URL, an
 * ADO.NET key-value string, a host[:port] or a broker list.
 */
function templateFor(group, primary, examples, drivers, frameworks, assigned) {
  const engine = group.engine, example = examples[0]?.value ?? null;
  if (primary.role === 'host' && engine !== 'gcs') return { kind: 'host' };
  if (primary.role === 'brokers') return { kind: 'brokers' };
  if (primary.env.startsWith('ConnectionStrings__')) return { kind: 'keyvalue', style: engine === 'postgres' ? 'npgsql' : 'mysql' };
  if (example?.startsWith('jdbc:') || primary.env.startsWith('SPRING_DATASOURCE') || primary.env.startsWith('JDBC_')) return { kind: 'jdbc', scheme: { postgres: 'postgresql', mysql: frameworks.some(item => item.engine === 'mysql') && /mariadb/u.test(example ?? '') ? 'mariadb' : 'mysql', sqlite: 'sqlite' }[engine] ?? engine, query: queryOf(example) };
  if (engine === 'mysql' && !example && drivers.get('mysql')?.some(item => item.name === 'github.com/go-sql-driver/mysql')) return { kind: 'go-mysql' };
  if (engine === 's3' || engine === 'gcs') return assigned && !/^https?:\/\//u.test(assigned) ? { kind: 'hostport' } : { kind: 'url', scheme: 'http', query: null };
  if (engine === 'sqlite') return { kind: 'path', scheme: example ? /^(sqlite(?:\+[a-z0-9]+)?:\/\/\/?|file:)/u.exec(example)?.[1] ?? null : (frameworks.some(item => item.framework === 'prisma') ? 'file:' : null) };
  if (example) return { kind: 'url', scheme: /^[a-z0-9+]+/u.exec(example)[0], query: queryOf(example) };
  const python = drivers.get(engine)?.map(item => item.name) ?? [];
  const schemes = { postgres: 'postgresql', mysql: python.includes('pymysql') || python.includes('PyMySQL') ? 'mysql+pymysql' : 'mysql', redis: 'redis', mongodb: 'mongodb', rabbitmq: 'amqp' };
  return { kind: 'url', scheme: schemes[engine] ?? engine, query: engine === 'mongodb' ? 'authSource=admin' : null };
}
function queryOf(value) { const index = value?.indexOf('?') ?? -1; return index >= 0 ? value.slice(index + 1).replace(/[^A-Za-z0-9_=&.%-]/gu, '').slice(0, 256) || null : null; }
function hostOf(value) {
  const rest = value.replace(/^jdbc:/u, '').replace(/^[a-z0-9+]+:\/\//u, '');
  if (/^(?:sqlite|file)/u.test(value)) return null;
  const authority = rest.split(/[/?]/u)[0];
  const host = authority.slice(authority.lastIndexOf('@') + 1).split(',')[0].replace(/:[0-9]*$/u, '').toLowerCase();
  return host && !/[${}%<>]/u.test(host) && !/^[0-9.]+$/u.test(host) ? host : null;
}
function databaseOf(value, engine) {
  if (!['postgres', 'mysql', 'mongodb'].includes(engine)) return null;
  const path = /^(?:jdbc:)?[a-z0-9+]+:\/\/[^/]*\/([A-Za-z_][A-Za-z0-9_]{0,62})(?:[?#]|$)/u.exec(value)?.[1];
  return path ?? null;
}
function flywayVersion(path) { return /\/V([0-9]+(?:[._][0-9]+)*)__/u.exec(path)[1].split(/[._]/u).map(Number); }
function versionCompare(left, right) { for (let index = 0; index < Math.max(left.length, right.length); index += 1) { const delta = (left[index] ?? 0) - (right[index] ?? 0); if (delta) return delta; } return 0; }
function naturalCompare(left, right) { return left.localeCompare(right, 'en', { numeric: true }); }
function lineOf(text, index) { return text.slice(0, index).split('\n').length; }
function escape(value) { return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'); }
function compare(left, right) { return left < right ? -1 : left > right ? 1 : 0; }
