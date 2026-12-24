import { createHash } from 'node:crypto';
import { sqlTypeFamily } from '@thewrkr/worlds-contracts/storage-world';
import { MIGRATION_BOOKKEEPING_TABLES } from '@thewrkr/worlds-intake/storage/storage-schema-preview';

/**
 * How the wrkr drives each pinned storage engine: the container it runs, how
 * it knows the engine is ready, how it reads the schema the repository's
 * migrations built, how it seeds a dataset (through the engine's own client,
 * inside one transaction where the engine has them), how it reads the state a
 * run left, and how it observes the commands a run sent.
 *
 * Every value a model proposed reaches an engine only as a literal this code
 * quoted for that engine, into a table and columns the engine itself reported;
 * identifiers come from the engine's own schema, never from the dataset alone.
 */
export const STORAGE_CREDENTIALS = Object.freeze({ user: 'worlds', password: 'worlds-synthetic', root: 'worlds-synthetic-root' });
const BOOKKEEPING = new Set(MIGRATION_BOOKKEEPING_TABLES);
const sha = text => `sha256:${createHash('sha256').update(text).digest('hex')}`;

/** Runs a command in an engine container; returns stdout, failing with the engine's own message. */
export async function engineExec(backend, container, args, { input, env = {}, allowFailure = false, timeout = 120000 } = {}) {
  const result = await backend.readStreams(['exec', ...(input === undefined ? [] : ['-i']), ...Object.entries(env).flatMap(([key, value]) => ['-e', `${key}=${value}`]), container, ...args], { input: input === undefined ? undefined : Buffer.from(input, 'utf8'), anyExit: true, timeout, maxBytes: 16 * 1024 * 1024 });
  const stdout = result.stdout.toString('utf8'), stderr = result.stderr.toString('utf8');
  if (result.code !== 0 && !allowFailure) throw Object.assign(new Error(`${args[0]} failed in the storage engine: ${(stderr || stdout).trim().slice(-2000)}`), { code: 'STORAGE_ENGINE_COMMAND_FAILED' });
  return allowFailure ? { code: result.code, stdout, stderr } : stdout;
}

/** A SQL literal for one value in a column of the given type family. */
export function sqlLiteral(value, type, dialect) {
  if (value === null) return 'NULL';
  const family = sqlTypeFamily(type);
  if (family === 'boolean') return dialect === 'sqlite' ? (value === true || value === 1 ? '1' : '0') : (value === true || value === 1 ? 'TRUE' : 'FALSE');
  if (typeof value === 'boolean') return dialect === 'sqlite' ? (value ? '1' : '0') : value ? 'TRUE' : 'FALSE';
  if (typeof value === 'number') { if (!Number.isFinite(value)) throw new Error('A seed value is not a finite number'); return family === 'text' ? quote(String(value), dialect) : String(value); }
  if (typeof value === 'object') return quote(JSON.stringify(value), dialect);
  if (family === 'temporal' && dialect === 'mysql') return quote(value.replace('T', ' ').replace(/Z$/u, ''), dialect);
  return quote(value, dialect);
}
function quote(text, dialect) {
  if (text.includes('\0')) throw new Error('A seed value contains NUL');
  // MySQL seeds run with NO_BACKSLASH_ESCAPES, so every dialect doubles quotes only.
  void dialect;
  return `'${text.replaceAll("'", "''")}'`;
}
export function quoteIdentifier(name, dialect) {
  if (!/^[A-Za-z_][A-Za-z0-9_$]{0,62}$/u.test(name)) throw new Error(`Identifier ${name} is invalid`);
  return dialect === 'mysql' ? `\`${name}\`` : `"${name}"`;
}

/** INSERT statements for a SQL dataset, against the schema the engine reported. */
export function sqlSeedStatements(dataset, schema, dialect) {
  const tables = new Map(schema.tables.map(table => [table.name, table]));
  const statements = [];
  for (const table of dataset.tables) {
    const real = tables.get(table.name);
    if (!real) throw new Error(`The engine has no table ${table.name}`);
    const types = new Map(real.columns.map(column => [column.name, column.type]));
    for (const row of table.rows) {
      const columns = Object.keys(row);
      for (const column of columns) if (!types.has(column)) throw new Error(`Table ${table.name} has no column ${column}`);
      statements.push(`INSERT INTO ${quoteIdentifier(real.name, dialect)} (${columns.map(column => quoteIdentifier(column, dialect)).join(', ')}) VALUES (${columns.map(column => sqlLiteral(row[column], types.get(column), dialect)).join(', ')});`);
    }
  }
  return statements;
}

/**
 * The dataset that replays a captured engine dump into a cleared engine: every row the seeded state held, including
 * rows the repository's own migrations inserted (DDL+DML is common), not only the model's seed dataset. A
 * generated-always column is dropped so the engine regenerates it; a serial / by-default key keeps its captured value
 * so ids reproduce exactly. Used to reset between the cases of a batch through the client, with no container restart.
 * `dump` groups records by table, each record the engine's own JSON object for one row.
 */
export function datasetFromDump(dump, schema) {
  const generated = new Map((schema.tables ?? []).map(table => [table.name, new Set(table.columns.filter(column => column.generated).map(column => column.name))]));
  return { tables: [...dump].map(([name, records]) => {
    const drop = generated.get(name) ?? new Set();
    return { name, rows: records.map(record => { const row = JSON.parse(record); for (const column of drop) delete row[column]; return row; }) };
  }) };
}

/** Migration SQL for the engine-client formats, in the tool's order: only each file's up section. */
export function migrationSql(tool, files) {
  const section = (text, start, end) => { const from = text.search(start); if (from < 0) return ''; const rest = text.slice(from).replace(start, ''); const to = rest.search(end); return to < 0 ? rest : rest.slice(0, to); };
  return files.map(({ text }) => tool === 'goose' ? section(text, /--\s*\+goose\s+Up[^\n]*/iu, /--\s*\+goose\s+Down/iu).replace(/--\s*\+goose\s+Statement(?:Begin|End)[^\n]*/giu, '')
    : tool === 'dbmate' ? section(text, /--\s*migrate:up[^\n]*/iu, /--\s*migrate:down/iu) : text).join('\n;\n');
}

const tablesOf = rows => {
  const tables = new Map();
  for (const row of rows) {
    if (BOOKKEEPING.has(String(row.table).toLowerCase())) continue;
    const columns = tables.get(row.table) ?? [];
    columns.push({ name: row.name, type: normaliseType(row.type), nullable: Boolean(row.nullable), hasDefault: Boolean(row.hasDefault), generated: Boolean(row.generated) });
    tables.set(row.table, columns);
  }
  return { kind: 'sql', tables: [...tables].filter(([name]) => /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/u.test(name)).sort(([left], [right]) => left < right ? -1 : 1)
    .map(([name, columns]) => ({ name, columns: columns.filter(column => /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/u.test(column.name)).sort((left, right) => left.name < right.name ? -1 : 1) })) };
};
function normaliseType(type) {
  const value = String(type ?? '').toLowerCase().replace(/\s+/gu, ' ').trim();
  if (!value) return 'any';
  return /^[a-z][a-z0-9 _(),.]{0,63}$/u.test(value) ? value : value.replace(/[^a-z0-9 _(),.]/gu, '').slice(0, 64) || 'any';
}
const linesOf = text => text.split('\n').filter(Boolean);
/** Groups of `name\trecord` lines, each group's records sorted. */
function groupsOf(lines) {
  const groups = new Map();
  for (const line of lines) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const name = line.slice(0, tab), record = line.slice(tab + 1);
    if (BOOKKEEPING.has(name.toLowerCase())) continue;
    groups.set(name, [...(groups.get(name) ?? []), record]);
  }
  return new Map([...groups].map(([name, records]) => [name, records.sort()]));
}

const postgres = {
  port: 5432,
  dataDirectory: '/var/lib/postgresql',
  container: ({ database }) => ({
    env: { POSTGRES_USER: STORAGE_CREDENTIALS.user, POSTGRES_PASSWORD: STORAGE_CREDENTIALS.password, POSTGRES_DB: database },
    command: ['postgres', '-c', 'log_statement=all', '-c', 'log_line_prefix=%m [%p] app=%a ', '-c', 'log_min_messages=warning', '-c', 'log_connections=off'],
  }),
  psql: (ctx, sql, extra = []) => engineExec(ctx.backend, ctx.container, ['psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-At', '-U', STORAGE_CREDENTIALS.user, '-d', ctx.database, ...extra, '-f', '-'], { input: sql, env: { PGAPPNAME: 'worlds' } }),
  async ready(ctx) { return (await engineExec(ctx.backend, ctx.container, ['pg_isready', '-q', '-h', '127.0.0.1', '-U', STORAGE_CREDENTIALS.user, '-d', ctx.database], { allowFailure: true })).code === 0; },
  applySql(ctx, sql) { return this.psql(ctx, sql, ['--single-transaction']); },
  async introspect(ctx) {
    const rows = JSON.parse((await this.psql(ctx, `SELECT coalesce(json_agg(json_build_object('table', c.table_name, 'name', c.column_name, 'type', CASE WHEN c.data_type IN ('USER-DEFINED', 'ARRAY') THEN lower(c.udt_name) ELSE lower(c.data_type) END,
      'nullable', c.is_nullable = 'YES', 'hasDefault', c.column_default IS NOT NULL OR c.identity_generation = 'BY DEFAULT', 'generated', c.is_generated = 'ALWAYS' OR c.identity_generation = 'ALWAYS')), '[]')
      FROM information_schema.columns c JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE';`)).trim() || '[]');
    return tablesOf(rows);
  },
  async seed(ctx, dataset, schema) {
    const statements = sqlSeedStatements(dataset, schema, 'postgres');
    // Explicit keys do not advance a sequence; move each seeded table's sequences past its rows.
    const sequences = dataset.tables.flatMap(table => schema.tables.find(item => item.name === table.name).columns.filter(column => column.hasDefault && sqlTypeFamily(column.type) === 'integer')
      .map(column => `SELECT setval(pg_get_serial_sequence(${quote(`public.${quoteIdentifier(table.name, 'postgres')}`)}, ${quote(column.name)}), coalesce(max(${quoteIdentifier(column.name, 'postgres')}), 1), max(${quoteIdentifier(column.name, 'postgres')}) IS NOT NULL) FROM ${quoteIdentifier(table.name, 'postgres')} WHERE pg_get_serial_sequence(${quote(`public.${quoteIdentifier(table.name, 'postgres')}`)}, ${quote(column.name)}) IS NOT NULL;`));
    if (statements.length) await this.psql(ctx, [...statements, ...sequences].join('\n'), ['--single-transaction']);
  },
  /** Empties every table the migrations built, except migration bookkeeping, and restarts their sequences; seeding follows. */
  async clear(ctx, schema) {
    const tables = (schema.tables ?? []).map(table => `public.${quoteIdentifier(table.name, 'postgres')}`);
    if (tables.length) await this.psql(ctx, `TRUNCATE TABLE ${tables.join(', ')} RESTART IDENTITY CASCADE;`, ['--single-transaction']);
  },
  async dump(ctx) {
    const out = await this.psql(ctx, `CREATE FUNCTION pg_temp.worlds_dump() RETURNS SETOF text LANGUAGE plpgsql AS $pw$
      DECLARE t record; r text;
      BEGIN
        FOR t IN SELECT table_schema AS s, table_name AS n FROM information_schema.tables WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY 1, 2 LOOP
          FOR r IN EXECUTE format('SELECT to_jsonb(q)::text FROM %I.%I q', t.s, t.n) LOOP RETURN NEXT t.n || chr(9) || r; END LOOP;
        END LOOP;
      END $pw$;
      SELECT pg_temp.worlds_dump();`);
    return groupsOf(linesOf(out));
  },
  observer: 'log',
  commands(log) {
    const commands = [];
    for (const line of log.split('\n')) {
      const match = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)? \S+ \[\d+\] app=(.*?) LOG: {2}(statement|execute [^:]*): (.*)$/u.exec(line);
      if (match && match[1] !== 'worlds') commands.push(`${match[2].replace(/^execute .*/u, 'execute')}: ${match[3]}`);
    }
    return commands;
  },
  bind: (role, template, endpoint) => sqlBinding(role, template, endpoint, { scheme: 'postgresql', jdbc: 'postgresql', npgsql: true }),
};

const mysql = {
  port: 3306,
  dataDirectory: '/var/lib/mysql',
  container: ({ database }) => ({
    env: { MYSQL_DATABASE: database, MYSQL_USER: STORAGE_CREDENTIALS.user, MYSQL_PASSWORD: STORAGE_CREDENTIALS.password, MYSQL_ROOT_PASSWORD: STORAGE_CREDENTIALS.root },
    command: ['--general-log=1', '--general-log-file=/tmp/worlds-general.log', '--log-output=FILE'],
  }),
  client: ctx => ctx.profile.product === 'mariadb' ? 'mariadb' : 'mysql',
  sql(ctx, sql, extra = []) { return engineExec(ctx.backend, ctx.container, [this.client(ctx), '-uroot', `-p${STORAGE_CREDENTIALS.root}`, '-N', '-B', '--raw', ...extra, ctx.database], { input: sql }); },
  async ready(ctx) {
    const admin = ctx.profile.product === 'mariadb' ? 'mariadb-admin' : 'mysqladmin';
    return (await engineExec(ctx.backend, ctx.container, [admin, 'ping', '-h', '127.0.0.1', '--protocol=tcp', '-uroot', `-p${STORAGE_CREDENTIALS.root}`], { allowFailure: true })).code === 0
      && (await engineExec(ctx.backend, ctx.container, [this.client(ctx), '-uroot', `-p${STORAGE_CREDENTIALS.root}`, '-e', 'SELECT 1', ctx.database], { allowFailure: true })).code === 0;
  },
  applySql(ctx, sql) { return this.sql(ctx, sql); },
  async introspect(ctx) {
    const out = await this.sql(ctx, `SELECT JSON_OBJECT('table', c.TABLE_NAME, 'name', c.COLUMN_NAME, 'type', IF(c.COLUMN_TYPE = 'tinyint(1)', 'tinyint(1)', LOWER(c.DATA_TYPE)), 'nullable', c.IS_NULLABLE = 'YES',
      'hasDefault', (c.COLUMN_DEFAULT IS NOT NULL AND c.COLUMN_DEFAULT <> 'NULL') OR c.EXTRA LIKE '%auto_increment%' OR c.EXTRA LIKE '%DEFAULT_GENERATED%', 'generated', c.EXTRA LIKE '%VIRTUAL%' OR c.EXTRA LIKE '%STORED%' OR c.EXTRA LIKE '%PERSISTENT%')
      FROM information_schema.COLUMNS c JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME WHERE c.TABLE_SCHEMA = DATABASE() AND t.TABLE_TYPE = 'BASE TABLE';`);
    return tablesOf(linesOf(out).map(line => JSON.parse(line)));
  },
  async clear(ctx, schema) {
    const tables = (schema.tables ?? []).map(table => `TRUNCATE TABLE ${quoteIdentifier(table.name, 'mysql')};`);
    if (tables.length) await this.sql(ctx, ['SET FOREIGN_KEY_CHECKS = 0;', ...tables, 'SET FOREIGN_KEY_CHECKS = 1;'].join('\n'));
  },
  async seed(ctx, dataset, schema) {
    const statements = sqlSeedStatements(dataset, schema, 'mysql');
    if (statements.length) await this.sql(ctx, ["SET SESSION sql_mode = CONCAT(@@sql_mode, ',NO_BACKSLASH_ESCAPES');", 'START TRANSACTION;', ...statements, 'COMMIT;'].join('\n'));
  },
  async dump(ctx) {
    const schema = await this.introspectAll(ctx);
    if (!schema.length) return new Map();
    const script = schema.map(({ table, columns }) => `SELECT CONCAT(${quote(table)}, CHAR(9), JSON_OBJECT(${columns.map(column => `${quote(column)}, ${quoteIdentifier(column, 'mysql')}`).join(', ')})) FROM ${quoteIdentifier(table, 'mysql')};`).join('\n');
    return groupsOf(linesOf(await this.sql(ctx, script)));
  },
  async introspectAll(ctx) {
    const out = await this.sql(ctx, "SELECT c.TABLE_NAME, GROUP_CONCAT(c.COLUMN_NAME ORDER BY c.ORDINAL_POSITION SEPARATOR ',') FROM information_schema.COLUMNS c JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME WHERE c.TABLE_SCHEMA = DATABASE() AND t.TABLE_TYPE = 'BASE TABLE' GROUP BY c.TABLE_NAME ORDER BY c.TABLE_NAME;");
    return linesOf(out).map(line => { const [table, columns] = line.split('\t'); return { table, columns: columns.split(',') }; }).filter(item => /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/u.test(item.table) && item.columns.every(column => /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/u.test(column)));
  },
  observer: 'log-file',
  logFile: '/tmp/worlds-general.log',
  commands(log) {
    // Connections the wrkr itself made arrive over the socket; the program's arrive over TCP.
    const socket = new Set(), commands = [];
    for (const line of log.split('\n')) {
      const match = /(?:^|\t)\s*(\d+) (Connect|Query|Execute|Prepare|Init DB|Change user|Quit|Close stmt|Reset stmt|Fetch|Long Data)\t?(.*)$/u.exec(line);
      if (!match) continue;
      if (match[2] === 'Connect') { if (/ using Socket\b|Localhost via UNIX socket|@localhost on/u.test(match[3])) socket.add(match[1]); continue; }
      if (socket.has(match[1]) || ['Quit', 'Close stmt', 'Reset stmt'].includes(match[2])) continue;
      commands.push(`${match[2]}: ${match[3]}`);
    }
    return commands;
  },
  bind: (role, template, endpoint) => sqlBinding(role, template, endpoint, { scheme: 'mysql', jdbc: 'mysql', npgsql: false }),
};

/** SQLite has no server: a helper container with the sqlite3 client holds the database file in the world's volume. */
export const SQLITE_MOUNT = '/worlds-storage';
const sqlite = {
  port: null,
  dataDirectory: SQLITE_MOUNT,
  container: () => ({ env: {}, command: ['sh', '-c', 'mkdir -p /worlds-storage && chmod 0777 /worlds-storage && exec sleep 2147483647'], entrypoint: 'sh', user: '0' }),
  file: ctx => `${SQLITE_MOUNT}/${ctx.database}.db`,
  run(ctx, sql, args = []) { return engineExec(ctx.backend, ctx.container, ['sqlite3', '-bail', ...args, this.file(ctx)], { input: sql }); },
  async ready(ctx) { return (await engineExec(ctx.backend, ctx.container, ['sqlite3', '-version'], { allowFailure: true })).code === 0; },
  async applySql(ctx, sql) { await this.run(ctx, `BEGIN;\n${sql}\n;COMMIT;`); await this.permit(ctx); },
  async permit(ctx) { await engineExec(ctx.backend, ctx.container, ['sh', '-c', `touch ${this.file(ctx)} && chmod 0666 ${this.file(ctx)}`]); },
  async introspect(ctx) {
    await this.permit(ctx);
    const out = await this.run(ctx, "SELECT json_object('table', m.name, 'name', p.name, 'type', lower(p.type), 'nullable', p.\"notnull\" = 0 AND p.pk = 0, 'hasDefault', p.dflt_value IS NOT NULL OR (p.pk = 1 AND lower(p.type) = 'integer'), 'generated', p.hidden IN (2, 3)) FROM sqlite_master m JOIN pragma_table_xinfo(m.name) p WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%';");
    return tablesOf(linesOf(out).map(line => JSON.parse(line)).map(row => ({ ...row, nullable: row.nullable === 1 || row.nullable === true, hasDefault: row.hasDefault === 1 || row.hasDefault === true, generated: row.generated === 1 || row.generated === true })));
  },
  async clear(ctx, schema) {
    const tables = (schema.tables ?? []).map(table => table.name);
    if (!tables.length) return;
    const sequence = linesOf(await this.run(ctx, "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence';"))[0] === '1';
    await this.run(ctx, ['PRAGMA foreign_keys = OFF;', 'BEGIN;', ...tables.map(name => `DELETE FROM ${quoteIdentifier(name, 'sqlite')};`),
      ...(sequence ? [`DELETE FROM sqlite_sequence WHERE name IN (${tables.map(name => quote(name, 'sqlite')).join(', ')});`] : []), 'COMMIT;'].join('\n'));
  },
  async seed(ctx, dataset, schema) {
    const statements = sqlSeedStatements(dataset, schema, 'sqlite');
    if (statements.length) await this.run(ctx, ['BEGIN;', ...statements, 'COMMIT;'].join('\n'));
  },
  async dump(ctx) {
    const tables = linesOf(await this.run(ctx, "SELECT m.name || char(9) || group_concat(p.name, ',') FROM sqlite_master m JOIN pragma_table_info(m.name) p WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%' GROUP BY m.name ORDER BY m.name;"))
      .map(line => { const [table, columns] = line.split('\t'); return { table, columns: columns.split(',') }; }).filter(item => /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/u.test(item.table) && item.columns.every(column => /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/u.test(column)));
    if (!tables.length) return new Map();
    return groupsOf(linesOf(await this.run(ctx, tables.map(({ table, columns }) => `SELECT ${quote(table)} || char(9) || json_object(${columns.map(column => `${quote(column)}, ${quoteIdentifier(column, 'sqlite')}`).join(', ')}) FROM ${quoteIdentifier(table, 'sqlite')};`).join('\n'))));
  },
  observer: null,
  bind(role, template, endpoint) {
    const path = `${SQLITE_MOUNT}/${endpoint.database}.db`;
    if (role !== 'dsn' && role !== 'other') return null;
    if (template?.scheme === 'file:') return `file:${path}`;
    if (template?.scheme?.startsWith('sqlite')) return `${template.scheme.split(':')[0]}:///${path}`;
    return path;
  },
};

const REDIS_SEED = `local data = cjson.decode(ARGV[1])
for _, item in ipairs(data) do
  local t, k, v = item['type'], item['key'], item['value']
  if t == 'string' then redis.call('SET', k, v)
  elseif t == 'list' then for _, m in ipairs(v) do redis.call('RPUSH', k, m) end
  elseif t == 'set' then for _, m in ipairs(v) do redis.call('SADD', k, m) end
  elseif t == 'hash' then for f, m in pairs(v) do redis.call('HSET', k, f, m) end
  elseif t == 'zset' then for _, m in ipairs(v) do redis.call('ZADD', k, m['score'], m['member']) end
  end
end
return #data`;
const REDIS_DUMP = `local keys = redis.call('KEYS', '*')
table.sort(keys)
local out = {}
for _, k in ipairs(keys) do
  local t = redis.call('TYPE', k)['ok']
  local v
  if t == 'string' then v = redis.call('GET', k)
  elseif t == 'list' then v = redis.call('LRANGE', k, 0, -1)
  elseif t == 'set' then v = redis.call('SMEMBERS', k); table.sort(v)
  elseif t == 'hash' then v = redis.call('HGETALL', k)
  elseif t == 'zset' then v = redis.call('ZRANGE', k, 0, -1, 'WITHSCORES')
  elseif t == 'stream' then v = cjson.encode(redis.call('XRANGE', k, '-', '+'))
  else v = t end
  out[#out + 1] = cjson.encode({k, t, v})
end
return out`;
const redis = {
  port: 6379,
  dataDirectory: '/data',
  container: () => ({ env: {}, command: ['redis-server', '--appendonly', 'no', '--save', '', '--dir', '/data', '--protected-mode', 'no'] }),
  cli(ctx, args, input) { return engineExec(ctx.backend, ctx.container, ['redis-cli', '--no-auth-warning', ...args], input === undefined ? {} : { input }); },
  async ready(ctx) { return (await engineExec(ctx.backend, ctx.container, ['redis-cli', 'ping'], { allowFailure: true })).stdout.trim() === 'PONG'; },
  async introspect() { return { kind: 'schemaless' }; },
  async seed(ctx, dataset) {
    if (dataset.keys.length) await this.cli(ctx, ['-x', 'EVAL', REDIS_SEED, '0'], JSON.stringify(dataset.keys.map(item => item.type === 'hash' ? { ...item, value: Object.fromEntries(Object.entries(item.value).sort(([left], [right]) => left < right ? -1 : 1)) } : item)));
  },
  async clear(ctx) { await this.cli(ctx, ['FLUSHALL']); },
  async dump(ctx) { return new Map([['keys', linesOf(await this.cli(ctx, ['EVAL', REDIS_DUMP, '0'])).sort()]].filter(([, records]) => records.length)); },
  async beforeStop(ctx) { await this.cli(ctx, ['SAVE']); },
  observer: 'sidecar',
  sidecar: () => ({ entrypoint: 'redis-cli', args: ['monitor'], ready: logs => /^OK$/mu.test(logs) }),
  commands(log) {
    const commands = [];
    for (const line of log.split('\n')) {
      const match = /^\d+\.\d+ \[\d+ ([^\]]+)\] (.*)$/u.exec(line);
      if (match && !match[1].startsWith('127.0.0.1:') && !match[1].startsWith('[::1]') && match[1] !== 'lua' && !match[1].startsWith('unix:')) commands.push(match[2]);
    }
    return commands;
  },
  bind(role, template, endpoint) {
    if (role === 'dsn') return `${template?.scheme === 'rediss' ? 'redis' : template?.scheme ?? 'redis'}://${endpoint.host}:${endpoint.port}/0`;
    return { host: endpoint.host, port: String(endpoint.port), database: '0', password: '', user: '' }[role] ?? null;
  },
};

const mongodb = {
  port: 27017,
  dataDirectory: '/data/db',
  container: ({ database }) => ({ env: { MONGO_INITDB_ROOT_USERNAME: STORAGE_CREDENTIALS.user, MONGO_INITDB_ROOT_PASSWORD: STORAGE_CREDENTIALS.password, MONGO_INITDB_DATABASE: database }, command: ['mongod', '--profile', '2', '--slowms', '0'] }),
  shell(ctx, script) {
    return engineExec(ctx.backend, ctx.container, ['mongosh', '--quiet', '--norc', '-u', STORAGE_CREDENTIALS.user, '-p', STORAGE_CREDENTIALS.password, '--authenticationDatabase', 'admin', '--eval', script, 'mongodb://127.0.0.1:27017/admin']);
  },
  async ready(ctx) {
    if (ctx.firstStart) { const logs = await ctx.backend.run(['logs', ctx.container], { includeStderr: true, maxBuffer: 16 * 1024 * 1024 }); if (!/init process complete/iu.test(logs)) return false; }
    return (await engineExec(ctx.backend, ctx.container, ['mongosh', '--quiet', '--norc', '--eval', 'db.runCommand({ ping: 1 }).ok', 'mongodb://127.0.0.1:27017/admin'], { allowFailure: true })).stdout.trim() === '1';
  },
  async introspect() { return { kind: 'schemaless' }; },
  async seed(ctx, dataset) {
    const data = Buffer.from(JSON.stringify(dataset)).toString('base64');
    await this.shell(ctx, `const data = JSON.parse(Buffer.from('${data}', 'base64').toString('utf8')); const target = db.getSiblingDB(data.database); for (const collection of data.collections) if (collection.documents.length) target.getCollection(collection.name).insertMany(collection.documents.map(document => EJSON.deserialize(document)));`);
  },
  async clear(ctx) {
    await this.shell(ctx, `for (const name of db.adminCommand({ listDatabases: 1, nameOnly: true }).databases.map(item => item.name).filter(name => !['admin', 'config', 'local'].includes(name))) {
      const target = db.getSiblingDB(name);
      for (const collection of target.getCollectionNames().filter(item => !item.startsWith('system.'))) target.getCollection(collection).deleteMany({});
    }`);
  },
  async dump(ctx) {
    return groupsOf(linesOf(await this.shell(ctx, `for (const info of db.adminCommand({ listDatabases: 1, nameOnly: true }).databases.map(item => item.name).filter(name => !['admin', 'config', 'local'].includes(name)).sort()) {
      const target = db.getSiblingDB(info);
      for (const name of target.getCollectionNames().filter(name => !name.startsWith('system.')).sort()) for (const document of target.getCollection(name).find().toArray()) print(info + '.' + name + '\\t' + EJSON.stringify(document, { relaxed: false }));
    }`)));
  },
  observer: 'profile',
  async commandsFrom(ctx) {
    const out = await this.shell(ctx, `for (const name of db.adminCommand({ listDatabases: 1, nameOnly: true }).databases.map(item => item.name).filter(name => !['admin', 'config', 'local'].includes(name)).sort()) {
      for (const entry of db.getSiblingDB(name).system.profile.find({ appName: { $not: /^mongosh/ } }).sort({ ts: 1 }).toArray()) print(entry.op + ' ' + entry.ns + ' ' + Object.keys(entry.command ?? {})[0]);
    }`);
    return linesOf(out);
  },
  bind(role, template, endpoint) {
    if (role === 'dsn') return `mongodb://${STORAGE_CREDENTIALS.user}:${STORAGE_CREDENTIALS.password}@${endpoint.host}:${endpoint.port}/${endpoint.database}?${template?.query ?? 'authSource=admin'}`;
    return { host: endpoint.host, port: String(endpoint.port), user: STORAGE_CREDENTIALS.user, password: STORAGE_CREDENTIALS.password, database: endpoint.database }[role] ?? null;
  },
};

const minio = {
  port: 9000,
  dataDirectory: '/data',
  container: () => ({ env: { MINIO_ROOT_USER: STORAGE_CREDENTIALS.user, MINIO_ROOT_PASSWORD: STORAGE_CREDENTIALS.password, MINIO_BROWSER: 'off', MINIO_UPDATE: 'off' }, command: ['server', '/data'] }),
  mcEnv: { MC_HOST_pw: `http://${STORAGE_CREDENTIALS.user}:${STORAGE_CREDENTIALS.password}@127.0.0.1:9000`, MC_CONFIG_DIR: '/tmp/.mc' },
  mc(ctx, args, input) { return engineExec(ctx.backend, ctx.container, ['mc', '--quiet', '--no-color', ...args], { env: this.mcEnv, ...(input === undefined ? {} : { input }) }); },
  async ready(ctx) { return (await engineExec(ctx.backend, ctx.container, ['curl', '-sf', 'http://127.0.0.1:9000/minio/health/ready'], { allowFailure: true })).code === 0; },
  async introspect() { return { kind: 'schemaless' }; },
  async seed(ctx, dataset) {
    for (const bucket of dataset.buckets) {
      await this.mc(ctx, ['mb', '--ignore-existing', `pw/${bucket.name}`]);
      for (const object of bucket.objects) await this.mc(ctx, ['pipe', '--attr', `Content-Type=${object.contentType}`, `pw/${bucket.name}/${object.key}`], object.content);
    }
  },
  async dump(ctx) {
    const groups = new Map();
    const buckets = linesOf(await this.mc(ctx, ['ls', '--json', 'pw'])).map(line => JSON.parse(line)).filter(item => item.type === 'folder').map(item => item.key.replace(/\/$/u, '')).sort();
    if (buckets.length) groups.set('buckets', buckets);
    for (const bucket of buckets) {
      const objects = linesOf(await this.mc(ctx, ['ls', '--json', '--recursive', `pw/${bucket}`])).map(line => JSON.parse(line)).filter(item => item.type === 'file').map(item => JSON.stringify([item.key, item.size, item.etag])).sort();
      if (objects.length) groups.set(bucket, objects);
    }
    return groups;
  },
  observer: 'sidecar',
  sidecar(ctx) { return { entrypoint: 'mc', args: ['--quiet', '--no-color', 'admin', 'trace', '--json', 'pw'], env: this.mcEnv, probe: () => this.mc(ctx, ['ls', 'pw']), ready: logs => /"api"\s*:/u.test(logs) }; },
  commands(log) {
    const commands = [];
    for (const line of log.split('\n')) {
      if (!line.startsWith('{')) continue;
      let event; try { event = JSON.parse(line); } catch { continue; }
      const client = String(event.remotehost ?? event.client ?? '');
      if (!event.api || client.startsWith('127.0.0.1') || client.startsWith('[::1]')) continue;
      commands.push(`${event.api} ${event.path ?? ''}`.trim());
    }
    return commands;
  },
  bind(role, template, endpoint) {
    if (role === 'dsn') return template?.kind === 'hostport' ? `${endpoint.host}:${endpoint.port}` : `http://${endpoint.host}:${endpoint.port}`;
    return { host: endpoint.host, port: String(endpoint.port), 'access-key': STORAGE_CREDENTIALS.user, 'secret-key': STORAGE_CREDENTIALS.password, region: 'us-east-1' }[role] ?? null;
  },
  /** Every S3 SDK reads these, so the engine's synthetic credentials are bound with its endpoint. */
  companions: { AWS_ACCESS_KEY_ID: 'access-key', AWS_SECRET_ACCESS_KEY: 'secret-key', AWS_REGION: 'region', AWS_DEFAULT_REGION: 'region' },
};

/** The fake GCS server keeps objects in memory and preloads the seed from /data, so a restart is a reset. */
const fakeGcs = {
  port: 4443,
  dataDirectory: null,
  preload: '/data',
  container: ({ host }) => ({ env: {}, command: ['-scheme', 'http', '-port', '4443', '-backend', 'memory', '-data', '/data', '-public-host', `${host}:4443`, '-external-url', `http://${host}:4443`] }),
  async ready(ctx) { return (await engineExec(ctx.backend, ctx.container, ['wget', '-qO-', 'http://127.0.0.1:4443/storage/v1/b'], { allowFailure: true })).code === 0; },
  async introspect() { return { kind: 'schemaless' }; },
  /** Files to put under /data before the engine starts: /data/<bucket>/<key>. */
  preloadFiles(dataset) { return dataset.buckets.flatMap(bucket => bucket.objects.length ? bucket.objects.map(object => ({ path: `${bucket.name}/${object.key}`, content: object.content })) : [{ path: `${bucket.name}/.worlds-bucket`, content: '' }]); },
  async seed() {},
  async dump(ctx) {
    const get = async path => JSON.parse(await engineExec(ctx.backend, ctx.container, ['wget', '-qO-', `http://127.0.0.1:4443${path}`]));
    const groups = new Map();
    const buckets = ((await get('/storage/v1/b')).items ?? []).map(item => item.name).sort();
    if (buckets.length) groups.set('buckets', buckets);
    for (const bucket of buckets) {
      const objects = ((await get(`/storage/v1/b/${encodeURIComponent(bucket)}/o`)).items ?? []).filter(item => item.name !== '.worlds-bucket').map(item => JSON.stringify([item.name, String(item.size), item.md5Hash ?? item.crc32c ?? null])).sort();
      if (objects.length) groups.set(bucket, objects);
    }
    return groups;
  },
  observer: null,
  bind(role, template, endpoint) {
    if (role === 'dsn' || role === 'host') return template?.kind === 'hostport' ? `${endpoint.host}:${endpoint.port}` : `http://${endpoint.host}:${endpoint.port}`;
    return { port: String(endpoint.port) }[role] ?? null;
  },
};

const KAFKA_BIN = '/opt/kafka/bin';
const kafka = {
  port: 9092,
  dataDirectory: '/var/lib/kafka/data',
  container: ({ host }) => ({ env: {
    KAFKA_NODE_ID: '1', KAFKA_PROCESS_ROLES: 'broker,controller', KAFKA_LISTENERS: 'PLAINTEXT://0.0.0.0:9092,CONTROLLER://127.0.0.1:9093', KAFKA_ADVERTISED_LISTENERS: `PLAINTEXT://${host}:9092`,
    KAFKA_CONTROLLER_LISTENER_NAMES: 'CONTROLLER', KAFKA_LISTENER_SECURITY_PROTOCOL_MAP: 'CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT', KAFKA_CONTROLLER_QUORUM_VOTERS: '1@127.0.0.1:9093',
    KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR: '1', KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR: '1', KAFKA_TRANSACTION_STATE_LOG_MIN_ISR: '1', KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS: '0',
    KAFKA_LOG_DIRS: '/var/lib/kafka/data', CLUSTER_ID: 'cHJvb2Z3b3JsZC1zdG9yYWdl', KAFKA_HEAP_OPTS: '-Xmx384m -Xms128m',
  }, command: null }),
  tool: (ctx, name, args, input) => engineExec(ctx.backend, ctx.container, [`${KAFKA_BIN}/${name}`, '--bootstrap-server', '127.0.0.1:9092', ...args], input === undefined ? { timeout: 180000 } : { input, timeout: 180000 }),
  async ready(ctx) { return (await engineExec(ctx.backend, ctx.container, [`${KAFKA_BIN}/kafka-topics.sh`, '--bootstrap-server', '127.0.0.1:9092', '--list'], { allowFailure: true, timeout: 60000 })).code === 0; },
  async introspect() { return { kind: 'schemaless' }; },
  async seed(ctx, dataset) { await seedMessages(dataset, async (topic, messages) => {
    await this.tool(ctx, 'kafka-topics.sh', ['--create', '--if-not-exists', '--topic', topic, '--partitions', '1', '--replication-factor', '1']);
    if (messages.length) await this.tool(ctx, 'kafka-console-producer.sh', ['--topic', topic, '--property', 'parse.key=true', '--property', 'key.separator=\t', '--property', 'null.marker=\u0001'], messages.map(message => `${message.key ?? '\u0001'}\t${message.value}`).join('\n') + '\n');
  }); },
  async dump(ctx) {
    const groups = new Map();
    const topics = linesOf(await this.tool(ctx, 'kafka-topics.sh', ['--list'])).filter(topic => !topic.startsWith('__')).sort();
    if (topics.length) groups.set('topics', topics);
    for (const topic of topics) {
      const out = await this.tool(ctx, 'kafka-console-consumer.sh', ['--topic', topic, '--from-beginning', '--timeout-ms', '5000', '--consumer-property', 'enable.auto.commit=false', '--property', 'print.key=true', '--property', 'print.partition=true', '--property', 'print.offset=true', '--property', 'key.separator=\t'], undefined).catch(error => { if (/TimeoutException|Processed a total/u.test(String(error.message))) return ''; throw error; });
      const records = linesOf(out).filter(line => !/^Processed a total/u.test(line)).sort();
      if (records.length) groups.set(topic, records);
    }
    const offsets = linesOf(await this.tool(ctx, 'kafka-consumer-groups.sh', ['--describe', '--all-groups']).catch(() => '')).filter(line => /^\S+\s+\S+\s+\d+\s+\d+/u.test(line)).map(line => line.trim().split(/\s+/u).slice(0, 4).join(' ')).sort();
    if (offsets.length) groups.set('consumer-groups', offsets);
    return groups;
  },
  observer: null,
  bind(role, template, endpoint) { return ['brokers', 'dsn', 'host'].includes(role) ? `${endpoint.host}:${endpoint.port}` : role === 'port' ? String(endpoint.port) : null; },
};
const redpanda = {
  ...kafka,
  dataDirectory: '/var/lib/redpanda/data',
  container: ({ host }) => ({ env: {}, command: ['redpanda', 'start', '--mode', 'dev-container', '--smp', '1', '--memory', '512M', '--overprovisioned', '--kafka-addr', 'internal://0.0.0.0:9092', '--advertise-kafka-addr', `internal://${host}:9092`] }),
  rpk: (ctx, args, input) => engineExec(ctx.backend, ctx.container, ['rpk', ...args, '-X', 'brokers=127.0.0.1:9092'], input === undefined ? {} : { input }),
  async ready(ctx) { return (await engineExec(ctx.backend, ctx.container, ['rpk', 'cluster', 'health', '-X', 'brokers=127.0.0.1:9092'], { allowFailure: true })).stdout.includes('Healthy:                          true') || (await engineExec(ctx.backend, ctx.container, ['rpk', 'topic', 'list', '-X', 'brokers=127.0.0.1:9092'], { allowFailure: true })).code === 0; },
  async seed(ctx, dataset) { await seedMessages(dataset, async (topic, messages) => {
    await this.rpk(ctx, ['topic', 'create', topic, '-p', '1', '-r', '1']);
    for (const message of messages) await this.rpk(ctx, ['topic', 'produce', topic, ...(message.key === null ? [] : ['-k', message.key]), '-f', '%v'], message.value);
  }); },
  async dump(ctx) {
    const groups = new Map();
    const topics = linesOf(await this.rpk(ctx, ['topic', 'list'])).slice(1).map(line => line.trim().split(/\s+/u)[0]).filter(topic => topic && !topic.startsWith('_')).sort();
    if (topics.length) groups.set('topics', topics);
    for (const topic of topics) {
      const records = linesOf(await this.rpk(ctx, ['topic', 'consume', topic, '-o', 'start', '-n', '1000000', '--read-committed', '-f', '%p\t%o\t%k\t%v\n', '--offset', 'start']).catch(() => '')).sort();
      if (records.length) groups.set(topic, records);
    }
    return groups;
  },
};
async function seedMessages(dataset, write) {
  for (const channel of dataset.channels) {
    if (channel.messages.some(message => /[\n\t\u0001]/u.test(message.value) || /[\n\t\u0001]/u.test(message.key ?? ''))) throw new Error(`Topic ${channel.name} has a message with a newline or tab, which its engine's producer cannot seed`);
    await write(channel.name, channel.messages);
  }
}

const rabbitmq = {
  port: 5672,
  dataDirectory: '/var/lib/rabbitmq',
  hostname: 'worlds-rabbitmq',
  container: () => ({ env: { RABBITMQ_DEFAULT_USER: STORAGE_CREDENTIALS.user, RABBITMQ_DEFAULT_PASS: STORAGE_CREDENTIALS.password, RABBITMQ_NODENAME: 'rabbit@worlds-rabbitmq' }, command: null }),
  admin: (ctx, args) => engineExec(ctx.backend, ctx.container, ['rabbitmqadmin', '-u', STORAGE_CREDENTIALS.user, '-p', STORAGE_CREDENTIALS.password, ...args]),
  async ready(ctx) { return (await engineExec(ctx.backend, ctx.container, ['rabbitmq-diagnostics', '-q', 'check_port_connectivity'], { allowFailure: true, timeout: 60000 })).code === 0 && (await engineExec(ctx.backend, ctx.container, ['rabbitmqadmin', '-u', STORAGE_CREDENTIALS.user, '-p', STORAGE_CREDENTIALS.password, 'list', 'vhosts'], { allowFailure: true })).code === 0; },
  async introspect() { return { kind: 'schemaless' }; },
  async seed(ctx, dataset) { await seedMessages(dataset, async (queue, messages) => {
    await this.admin(ctx, ['declare', 'queue', `name=${queue}`, 'durable=true']);
    for (const message of messages) await this.admin(ctx, ['publish', 'exchange=amq.default', `routing_key=${queue}`, `payload=${message.value}`, `properties=${JSON.stringify({ delivery_mode: 2, ...(message.key === null ? {} : { message_id: message.key }) })}`]);
  }); },
  async dump(ctx) {
    const groups = new Map();
    const queues = JSON.parse(await this.admin(ctx, ['-f', 'raw_json', 'list', 'queues', 'name'])).map(item => item.name).filter(name => !name.startsWith('amq.')).sort();
    if (queues.length) groups.set('queues', queues);
    for (const queue of queues) {
      const messages = JSON.parse(await this.admin(ctx, ['-f', 'raw_json', 'get', `queue=${queue}`, 'count=1000', 'ackmode=ack_requeue_true']) || '[]').map(item => JSON.stringify([item.payload, item.properties?.message_id ?? null]));
      if (messages.length) groups.set(queue, messages);
    }
    return groups;
  },
  observer: null,
  bind(role, template, endpoint) {
    if (role === 'dsn') return `${template?.scheme === 'amqps' ? 'amqp' : 'amqp'}://${STORAGE_CREDENTIALS.user}:${STORAGE_CREDENTIALS.password}@${endpoint.host}:${endpoint.port}/`;
    return { host: endpoint.host, port: String(endpoint.port), user: STORAGE_CREDENTIALS.user, password: STORAGE_CREDENTIALS.password }[role] ?? null;
  },
};

/** The driver for one pinned profile, by its product. */
export function storageEngineDriver(profile) {
  const driver = { postgres, mysql, mariadb: mysql, sqlite, redis, mongodb, minio, 'fake-gcs-server': fakeGcs, kafka, redpanda, rabbitmq }[profile.product];
  if (!driver) throw new Error(`No storage engine driver runs ${profile.product}`);
  return driver;
}

function sqlBinding(role, template, endpoint, { scheme, jdbc, npgsql }) {
  const { host, port, database } = endpoint, { user, password } = STORAGE_CREDENTIALS;
  if (role === 'dsn') {
    if (template?.kind === 'jdbc') return `jdbc:${template.scheme ?? jdbc}://${host}:${port}/${database}${template.query ? `?${template.query}` : ''}`;
    if (template?.kind === 'go-mysql') return `${user}:${password}@tcp(${host}:${port})/${database}`;
    if (template?.kind === 'keyvalue') return template.style === 'npgsql' && npgsql ? `Host=${host};Port=${port};Database=${database};Username=${user};Password=${password}` : `Server=${host};Port=${port};Database=${database};User ID=${user};Password=${password}`;
    return `${template?.scheme ?? scheme}://${user}:${password}@${host}:${port}/${database}${template?.query ? `?${template.query}` : ''}`;
  }
  return { host, port: String(port), user, password, database }[role] ?? null;
}

export function digestText(text) { return sha(text); }
