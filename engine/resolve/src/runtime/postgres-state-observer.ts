import { z } from "zod";

const identifier = z.string().min(1).max(63).refine(value => !value.includes("\0") && Buffer.byteLength(value, "utf8") <= 63);
const scalar = z.union([z.string().max(8192).refine(value => !value.includes("\0")), z.number().int().safe(), z.boolean(), z.null()]);
export const postgresObservationSchema = z.object({
  schemaVersion: z.literal(1),
  includeIdentity: z.literal(true).optional(),
  selectors: z.array(z.object({
    id: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,79}$/u),
    schema: identifier.default("public"), table: identifier,
    columns: z.array(identifier).min(1).max(64),
    where: z.record(identifier, scalar),
    limit: z.number().int().min(1).max(10000).default(100),
  }).strict()).min(1).max(16),
}).strict();
export type PostgresObservationPlan = z.infer<typeof postgresObservationSchema>;

const name = (value: string) => `"${value.replaceAll('"', '""')}"`;
const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

/** No SQL expressions, command strings, joins, or casts supplied by callers.
 * Values remain PostgreSQL text (or SQL NULL), avoiding JS number rounding. */
export function postgresObservationSql(raw: unknown): { plan: PostgresObservationPlan; sql: string } {
  const plan = postgresObservationSchema.parse(raw);
  if (new Set(plan.selectors.map(item => item.id)).size !== plan.selectors.length) throw new Error("Database observation selector IDs must be unique.");
  const fields = plan.selectors.flatMap(selector => {
    if (new Set(selector.columns).size !== selector.columns.length) throw new Error("Database observation columns must be unique.");
    const relation = `${name(selector.schema)}.${name(selector.table)}`;
    const predicates = Object.entries(selector.where).map(([key, value]) => `${name(key)} ${value === null ? "IS NULL" : `= ${literal(String(value))}`}`);
    const projection = selector.columns.flatMap(column => [literal(column), `${name(column)}::text`]).join(", ");
    const order = selector.columns.map(column => `${name(column)}::text COLLATE "C" NULLS FIRST`).join(", ");
    return [literal(selector.id), `(WITH selected AS MATERIALIZED (
      SELECT jsonb_build_object(${projection}) AS row_value FROM ${relation}
      ${predicates.length ? `WHERE ${predicates.join(" AND ")}` : ""}
      ORDER BY ${order} LIMIT ${selector.limit + 1}
    ) SELECT jsonb_build_object(
      ${plan.includeIdentity ? `'relationOid', ${literal(relation)}::regclass::oid::text,` : ""}
      'schema', (SELECT nspname FROM pg_namespace WHERE oid = (SELECT relnamespace FROM pg_class WHERE oid = ${literal(relation)}::regclass)),
      'table', (SELECT relname FROM pg_class WHERE oid = ${literal(relation)}::regclass),
      'relationKind', (SELECT relkind::text FROM pg_class WHERE oid = ${literal(relation)}::regclass),
      'columnTypes', (SELECT jsonb_object_agg(attname, format_type(atttypid, atttypmod)) FROM pg_attribute
        WHERE attrelid = ${literal(relation)}::regclass AND attnum > 0 AND NOT attisdropped AND attname IN (${selector.columns.map(literal).join(", ")})),
      'overflow', (SELECT count(*) > ${selector.limit} FROM selected),
      'rows', COALESCE((SELECT jsonb_agg(row_value ORDER BY row_value::text COLLATE "C") FROM selected), '[]'::jsonb)
    ))`];
  });
  return { plan, sql: `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL standard_conforming_strings = on;
SET LOCAL search_path = pg_catalog;
SET LOCAL timezone = 'UTC';
SET LOCAL datestyle = 'ISO, YMD';
SET LOCAL intervalstyle = 'iso_8601';
SET LOCAL bytea_output = 'hex';
SELECT jsonb_build_object('encoding', 'postgres-text@1',
${plan.includeIdentity ? `'identity', jsonb_build_object('systemIdentifier', (SELECT system_identifier::text FROM pg_control_system()), 'database', current_database(), 'databaseOid', (SELECT oid::text FROM pg_database WHERE datname = current_database())),` : ""}
'relations', jsonb_build_object(${fields.join(", ")}));
COMMIT;` };
}

export function validatePostgresObservation(plan: PostgresObservationPlan, raw: unknown): void {
  const envelope = z.object({ encoding: z.literal("postgres-text@1"),
    identity: z.object({ systemIdentifier: z.string().regex(/^[1-9][0-9]*$/u), database: z.string().min(1), databaseOid: z.string().regex(/^[1-9][0-9]*$/u) }).strict().optional(),
    relations: z.record(z.string(), z.object({
    schema: z.string(), table: z.string(), relationKind: z.enum(["r", "p"]),
    relationOid: z.string().regex(/^[1-9][0-9]*$/u).optional(),
    columnTypes: z.record(z.string(), z.string()), overflow: z.boolean(),
    rows: z.array(z.record(z.string(), z.string().nullable())),
  }).strict()) }).strict().parse(raw);
  if (Boolean(envelope.identity) !== Boolean(plan.includeIdentity)) throw new Error("Database observation identity differs from the requested identity scope.");
  if (Object.keys(envelope.relations).length !== plan.selectors.length) throw new Error("Database observation returned an unexpected selector set.");
  for (const selector of plan.selectors) {
    const observed = envelope.relations[selector.id];
    if (!observed || observed.schema !== selector.schema || observed.table !== selector.table) throw new Error("Database observation relation identity differs from the requested selector.");
    if (Boolean(observed.relationOid) !== Boolean(plan.includeIdentity)) throw new Error("Database observation lacks its requested physical relation identity.");
    if (observed.overflow || observed.rows.length > selector.limit) throw new Error(`Database observation '${selector.id}' exceeded its explicit row limit; no complete-state claim is available.`);
    const expectedColumns = [...selector.columns].sort().join("\0");
    if (Object.keys(observed.columnTypes).sort().join("\0") !== expectedColumns || observed.rows.some(row => Object.keys(row).sort().join("\0") !== expectedColumns)) throw new Error("Database observation column shape differs from its frozen projection.");
  }
}
