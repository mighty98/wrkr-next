import { STORAGE_WORLD_LIMITS, validateStorageSchema } from '@thewrkr/worlds-contracts/storage-world';

/**
 * A static preview of the schema a repository's migrations build, read from
 * the migration files alone. It only tells a seed author which tables and
 * columns exist; it decides nothing. The schema a seed is checked against is
 * the one the engine reports after the migrations really ran.
 *
 * Read: SQL DDL (CREATE TABLE, ALTER TABLE ADD/DROP COLUMN, DROP TABLE) in
 * any SQL migration format, Prisma models, Rails migrations and schema.rb,
 * alembic `op.create_table` and knex `createTable`. Anything else yields null.
 */
const BOOKKEEPING = new Set(['alembic_version', 'flyway_schema_history', 'schema_migrations', 'ar_internal_metadata', 'knex_migrations', 'knex_migrations_lock', 'goose_db_version', '_prisma_migrations', 'django_migrations', '__diesel_schema_migrations', '_sqlx_migrations', 'databasechangelog', 'databasechangeloglock']);
/** Migration bookkeeping tables: never seeded, never shown as data. */
export const MIGRATION_BOOKKEEPING_TABLES = Object.freeze([...BOOKKEEPING].sort());
const identifier = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/u;

export function previewStorageSchema(migrations, read) {
  if (!migrations) return null;
  const tables = new Map();
  const text = path => read(path)?.text ?? '';
  const files = migrations.files;
  try {
    if (['flyway', 'prisma', 'golang-migrate', 'diesel', 'sql-files'].includes(migrations.tool)) for (const path of files) applySql(tables, text(path));
    else if (migrations.tool === 'goose') for (const path of files) applySql(tables, section(text(path), /--\s*\+goose\s+Up/iu, /--\s*\+goose\s+Down/iu));
    else if (migrations.tool === 'dbmate') for (const path of files) applySql(tables, section(text(path), /--\s*migrate:up/iu, /--\s*migrate:down/iu));
    else if (migrations.tool === 'rails') for (const path of files) applyRails(tables, text(path));
    else if (migrations.tool === 'alembic') for (const path of files.filter(item => item.endsWith('.py'))) applyAlembic(tables, text(path));
    else if (migrations.tool === 'knex') for (const path of files.filter(item => !/knexfile/u.test(item))) applyKnex(tables, text(path));
    else return null;
  } catch { return null; }
  return schemaOf(tables);
}

/** A preview from a Prisma schema alone (no migrations committed). */
export function previewPrismaSchema(text) {
  const tables = new Map();
  for (const model of text.matchAll(/^model\s+([A-Za-z_]\w*)\s*\{([\s\S]*?)^\}/gmu)) {
    const body = model[2];
    const name = /@@map\("([^"]+)"\)/u.exec(body)?.[1] ?? model[1];
    const models = new Set([...text.matchAll(/^(?:model|type)\s+([A-Za-z_]\w*)/gmu)].map(match => match[1]));
    const columns = new Map();
    for (const line of body.split('\n')) {
      const field = /^\s*([A-Za-z_]\w*)\s+([A-Za-z_]\w*)(\[\])?(\?)?(.*)$/u.exec(line);
      if (!field || line.trim().startsWith('@@') || models.has(field[2]) || field[3]) continue;
      const column = /@map\("([^"]+)"\)/u.exec(field[5])?.[1] ?? field[1];
      const type = { Int: 'integer', BigInt: 'bigint', String: 'text', Boolean: 'boolean', DateTime: 'timestamp', Float: 'double precision', Decimal: 'numeric', Json: 'jsonb', Bytes: 'bytea' }[field[2]] ?? 'text';
      columns.set(column, { name: column, type, nullable: Boolean(field[4]), hasDefault: /@default\(|@updatedAt/u.test(field[5]), generated: false });
    }
    if (columns.size) tables.set(name, columns);
  }
  return schemaOf(tables);
}

function applySql(tables, raw) {
  const sql = raw.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/--[^\n]*/gu, '').replace(/\$\$[\s\S]*?\$\$/gu, "''");
  for (const statement of splitTop(sql, ';')) {
    const create = /^\s*CREATE\s+(?:UNLOGGED\s+|TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?((?:[`"[]?\w+[`"\]]?\.)?[`"[]?\w+[`"\]]?)\s*\(([\s\S]*)\)\s*[^)]*$/iu.exec(statement);
    if (create) {
      const name = tableName(create[1]);
      if (!name) continue;
      const columns = new Map();
      for (const part of splitTop(create[2], ',')) {
        const column = sqlColumn(part);
        if (column) columns.set(column.name, column);
        const key = /^\s*PRIMARY\s+KEY\s*\(([^)]*)\)/iu.exec(part);
        if (key) for (const keyed of key[1].split(',').map(item => unquote(item.trim()))) { const found = columns.get(keyed); if (found) found.nullable = false; }
      }
      tables.set(name, columns);
      continue;
    }
    const alter = /^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?((?:[`"[]?\w+[`"\]]?\.)?[`"[]?\w+[`"\]]?)\s+([\s\S]*)$/iu.exec(statement);
    if (alter) {
      const columns = tables.get(tableName(alter[1]));
      if (!columns) continue;
      for (const action of splitTop(alter[2], ',')) {
        const add = /^\s*ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([\s\S]*)$/iu.exec(action);
        const drop = /^\s*DROP\s+(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?([`"[]?\w+[`"\]]?)/iu.exec(action);
        const rename = /^\s*RENAME\s+(?:COLUMN\s+)?([`"[]?\w+[`"\]]?)\s+TO\s+([`"[]?\w+[`"\]]?)/iu.exec(action);
        if (add && !/^\s*(?:CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK|INDEX|KEY)\b/iu.test(add[1])) { const column = sqlColumn(add[1]); if (column) columns.set(column.name, column); }
        else if (drop && !/^\s*DROP\s+(?:CONSTRAINT|INDEX|PRIMARY|FOREIGN|DEFAULT)\b/iu.test(action)) columns.delete(unquote(drop[1]));
        else if (rename) { const found = columns.get(unquote(rename[1])); if (found) { columns.delete(found.name); columns.set(unquote(rename[2]), { ...found, name: unquote(rename[2]) }); } }
        const notNull = /^\s*ALTER\s+(?:COLUMN\s+)?([`"[]?\w+[`"\]]?)\s+SET\s+NOT\s+NULL/iu.exec(action);
        if (notNull && columns.get(unquote(notNull[1]))) columns.get(unquote(notNull[1])).nullable = false;
        const setDefault = /^\s*ALTER\s+(?:COLUMN\s+)?([`"[]?\w+[`"\]]?)\s+SET\s+DEFAULT/iu.exec(action);
        if (setDefault && columns.get(unquote(setDefault[1]))) columns.get(unquote(setDefault[1])).hasDefault = true;
      }
      continue;
    }
    const drop = /^\s*DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?((?:[`"[]?\w+[`"\]]?\.)?[`"[]?\w+[`"\]]?)/iu.exec(statement);
    if (drop) tables.delete(tableName(drop[1]));
  }
}
function sqlColumn(part) {
  const match = /^\s*([`"[]?[A-Za-z_][\w$]*[`"\]]?)\s+([A-Za-z][\w]*(?:\s+(?:varying|precision|zone|with(?:out)?\s+time\s+zone|time))*(?:\s*\([^)]*\))?(?:\s+unsigned)?(?:\[\])?)([\s\S]*)$/iu.exec(part);
  if (!match || /^(?:CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK|INDEX|KEY|EXCLUDE|LIKE|FULLTEXT|SPATIAL)$/iu.test(unquote(match[1]))) return null;
  const name = unquote(match[1]);
  if (!identifier.test(name)) return null;
  const rest = match[3];
  const typeText = match[2].toLowerCase().replace(/\s+/gu, ' ').replace(/^(enum|set)\s*\(.*\)$/u, '$1');
  const type = /^[a-z][a-z0-9 _(),.]{0,63}$/u.test(typeText) ? typeText : typeText.replace(/\(.*$/u, '');
  const serial = /^(?:small|big)?serial/u.test(type);
  const primary = /\bPRIMARY\s+KEY\b/iu.test(rest);
  const rowid = primary && /^integer$/u.test(type);
  const generated = /\bGENERATED\s+ALWAYS\s+AS\s*\(/iu.test(rest) || /\bGENERATED\s+ALWAYS\s+AS\s+IDENTITY\b/iu.test(rest);
  return { name, type, nullable: !/\bNOT\s+NULL\b/iu.test(rest) && !primary, hasDefault: serial || rowid || /\b(?:DEFAULT|AUTO_INCREMENT|AUTOINCREMENT|IDENTITY)\b/iu.test(rest), generated };
}
function applyRails(tables, text) {
  for (const create of text.matchAll(/create_table\s+[:"']?(\w+)["']?([^\n]*)do\s*\|(\w+)\|([\s\S]*?)\n\s*end/gu)) {
    const columns = new Map();
    if (!/id:\s*false/u.test(create[2])) columns.set('id', { name: 'id', type: 'bigint', nullable: false, hasDefault: true, generated: false });
    const t = create[3];
    for (const line of create[4].split('\n')) {
      const timestamps = new RegExp(`^\\s*${t}\\.timestamps\\b`, 'u').test(line);
      if (timestamps) { for (const name of ['created_at', 'updated_at']) columns.set(name, { name, type: 'timestamp', nullable: /null:\s*true/u.test(line), hasDefault: false, generated: false }); continue; }
      const field = new RegExp(`^\\s*${t}\\.(\\w+)\\s+[:"']?(\\w+)["']?(.*)$`, 'u').exec(line);
      if (!field || ['index', 'references', 'belongs_to'].includes(field[1])) {
        const reference = new RegExp(`^\\s*${t}\\.(?:references|belongs_to)\\s+[:"']?(\\w+)["']?(.*)$`, 'u').exec(line);
        if (reference) columns.set(`${reference[1]}_id`, { name: `${reference[1]}_id`, type: 'bigint', nullable: !/null:\s*false/u.test(reference[2]), hasDefault: false, generated: false });
        continue;
      }
      const type = { string: 'character varying', text: 'text', integer: 'integer', bigint: 'bigint', boolean: 'boolean', datetime: 'timestamp', timestamp: 'timestamp', date: 'date', decimal: 'numeric', float: 'double precision', json: 'json', jsonb: 'jsonb', uuid: 'uuid', binary: 'bytea' }[field[1]] ?? 'text';
      columns.set(field[2], { name: field[2], type, nullable: !/null:\s*false/u.test(field[3]), hasDefault: /default:/u.test(field[3]), generated: false });
    }
    tables.set(create[1], columns);
  }
  for (const add of text.matchAll(/add_column\s+[:"']?(\w+)["']?\s*,\s*[:"']?(\w+)["']?\s*,\s*[:"']?(\w+)["']?([^\n]*)/gu)) {
    const columns = tables.get(add[1]);
    if (columns) columns.set(add[2], { name: add[2], type: add[3] === 'string' ? 'character varying' : add[3], nullable: !/null:\s*false/u.test(add[4]), hasDefault: /default:/u.test(add[4]), generated: false });
  }
}
function applyAlembic(tables, text) {
  const upgrade = section(text, /def\s+upgrade\s*\(/u, /def\s+downgrade\s*\(/u);
  for (const create of upgrade.matchAll(/op\.create_table\(\s*["'](\w+)["']([\s\S]*?)\n\s*\)/gu)) {
    const columns = new Map();
    for (const column of create[2].matchAll(/sa\.Column\(\s*["'](\w+)["']\s*,\s*(?:sa\.|postgresql\.|mysql\.)?(\w+)(?:\([^)]*\))?([^\n]*)/gu)) {
      const type = { Integer: 'integer', BigInteger: 'bigint', SmallInteger: 'smallint', String: 'character varying', Text: 'text', Boolean: 'boolean', DateTime: 'timestamp', Date: 'date', Numeric: 'numeric', Float: 'double precision', JSON: 'json', JSONB: 'jsonb', UUID: 'uuid', LargeBinary: 'bytea', Enum: 'enum' }[column[2]] ?? 'text';
      const primary = /primary_key\s*=\s*True/u.test(column[3]);
      columns.set(column[1], { name: column[1], type, nullable: primary ? false : !/nullable\s*=\s*False/u.test(column[3]), hasDefault: (primary && /integer/iu.test(type)) || /(?:server_)?default\s*=/u.test(column[3]), generated: false });
    }
    tables.set(create[1], columns);
  }
}
function applyKnex(tables, text) {
  const up = section(text, /(?:exports\.up|up\s*[:=(])/u, /(?:exports\.down|down\s*[:=(])/u);
  for (const create of up.matchAll(/createTable(?:IfNotExists)?\(\s*["'](\w+)["']\s*,\s*(?:function\s*)?\(?\s*(\w+)\s*\)?\s*(?:=>)?\s*\{?([\s\S]*?)(?:\}\s*\)|\)\s*;?\s*$)/gmu)) {
    const columns = new Map();
    const t = create[2];
    for (const field of create[3].matchAll(new RegExp(`${t}\\.(\\w+)\\(\\s*["'](\\w+)["'][^)]*\\)([^;\\n]*)`, 'gu'))) {
      if (field[1] === 'timestamps') continue;
      const type = { increments: 'integer', bigIncrements: 'bigint', integer: 'integer', bigInteger: 'bigint', string: 'character varying', text: 'text', boolean: 'boolean', date: 'date', datetime: 'timestamp', timestamp: 'timestamp', decimal: 'numeric', float: 'real', double: 'double precision', json: 'json', jsonb: 'jsonb', uuid: 'uuid', binary: 'bytea', enu: 'text', enum: 'text' }[field[1]];
      if (!type) continue;
      const increments = /increments/iu.test(field[1]);
      columns.set(field[2], { name: field[2], type, nullable: !increments && !/\.notNullable\(\)|\.primary\(\)/u.test(field[3]), hasDefault: increments || /\.defaultTo\(/u.test(field[3]), generated: false });
    }
    if (/\.timestamps\(/u.test(create[3])) for (const name of ['created_at', 'updated_at']) columns.set(name, { name, type: 'timestamp', nullable: true, hasDefault: false, generated: false });
    tables.set(create[1], columns);
  }
}
function schemaOf(tables) {
  const list = [...tables].filter(([name, columns]) => identifier.test(name) && !BOOKKEEPING.has(name.toLowerCase()) && columns.size).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).slice(0, STORAGE_WORLD_LIMITS.tables)
    .map(([name, columns]) => ({ name, columns: [...columns.values()].filter(column => identifier.test(column.name)).sort((left, right) => left.name < right.name ? -1 : 1).slice(0, STORAGE_WORLD_LIMITS.columns) }));
  try { return validateStorageSchema({ kind: 'sql', tables: list }); } catch { return null; }
}
function section(text, start, end) {
  const from = text.search(start);
  if (from < 0) return '';
  const rest = text.slice(from);
  const to = rest.slice(1).search(end);
  return to < 0 ? rest : rest.slice(0, to + 1);
}
function splitTop(text, separator) {
  const parts = [];
  let depth = 0, quote = null, current = '';
  for (const char of text) {
    if (quote) { if (char === quote) quote = null; current += char; continue; }
    if (char === "'" || char === '"' || char === '`') quote = char;
    else if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    else if (char === separator && depth === 0) { if (current.trim()) parts.push(current); current = ''; continue; }
    current += char;
  }
  if (current.trim()) parts.push(current);
  return parts;
}
function tableName(raw) { const name = unquote(raw.split('.').pop()); return identifier.test(name) ? name : null; }
function unquote(value) { return value.replace(/^[`"[]|[`"\]]$/gu, ''); }
