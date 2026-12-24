import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";

const MAX_SHARD_BYTES = 256 * 1024;
const MAX_CACHE_PAGES = 131_072; // 512 MiB at SQLite's default 4 KiB page size.
const MAX_WAL_BYTES = 32 * 1024 * 1024;
const MAX_CACHE_PAYLOAD_BYTES = 384 * 1024 * 1024;
const RETAINED_CACHE_PAYLOAD_BYTES = 320 * 1024 * 1024;

type Statement = {
  get(...values: unknown[]): unknown;
  run(...values: unknown[]): unknown;
};
type Database = {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  close(): void;
};

/** A packed, process-safe content-addressed store for small graph-analysis
 * shards. The previous one-JSON-file-per-shard layout consumed hundreds of MB
 * in directory/inode overhead and made cache discovery itself expensive. */
export class NerveShardCache {
  private constructor(private readonly database: Database) {}

  static async open(directory: string): Promise<NerveShardCache> {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const { DatabaseSync } = await import("node:sqlite");
    const path = join(directory, "shards.sqlite");
    const database = new DatabaseSync(path) as unknown as Database;
    // Cache contents never add graph facts. Keep cache pressure from becoming
    // an analysis failure or an unbounded disk/memory commitment: SQLite
    // enforces the database ceiling, checkpoints WAL eagerly, and puts sort
    // scratch on disk rather than retaining a large in-process temp store.
    database.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=10000; PRAGMA temp_store=FILE; PRAGMA wal_autocheckpoint=1000; PRAGMA journal_size_limit=${MAX_WAL_BYTES}; PRAGMA max_page_count=${MAX_CACHE_PAGES};`);
    database.exec("CREATE TABLE IF NOT EXISTS shards (kind TEXT NOT NULL, key TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(kind,key)) WITHOUT ROWID;");
    // Account at mutation time, including writes from older processes sharing
    // this database. Repeated SUM(payload) scans otherwise read the entire
    // cache during every analysis, even when nothing needs eviction.
    database.exec("BEGIN IMMEDIATE;");
    try {
      database.exec("CREATE TABLE IF NOT EXISTS shard_usage (id INTEGER PRIMARY KEY CHECK(id=1), count INTEGER NOT NULL, bytes INTEGER NOT NULL);");
      if (!database.prepare("SELECT id FROM shard_usage WHERE id=1").get()) {
        database.exec("INSERT INTO shard_usage SELECT 1,COUNT(*),COALESCE(SUM(length(CAST(payload AS BLOB))),0) FROM shards;");
      }
      database.exec(`
        CREATE TRIGGER IF NOT EXISTS shard_usage_insert AFTER INSERT ON shards BEGIN
          UPDATE shard_usage SET count=count+1,bytes=bytes+length(CAST(NEW.payload AS BLOB)) WHERE id=1;
        END;
        CREATE TRIGGER IF NOT EXISTS shard_usage_delete AFTER DELETE ON shards BEGIN
          UPDATE shard_usage SET count=count-1,bytes=bytes-length(CAST(OLD.payload AS BLOB)) WHERE id=1;
        END;
        CREATE TRIGGER IF NOT EXISTS shard_usage_update AFTER UPDATE OF payload ON shards BEGIN
          UPDATE shard_usage SET bytes=bytes-length(CAST(OLD.payload AS BLOB))+length(CAST(NEW.payload AS BLOB)) WHERE id=1;
        END;
        COMMIT;
      `);
    } catch (error) {
      database.exec("ROLLBACK;");
      database.close();
      throw error;
    }
    await chmod(path, 0o600);
    return new NerveShardCache(database);
  }

  read<T>(kind: "syntax" | "symbol", key: string): T | null {
    // Check byte length before pulling a historic or corrupt oversized TEXT
    // value into the runtime heap. A cache miss merely rebuilds the shard.
    try {
      const size = this.database.prepare("SELECT length(CAST(payload AS BLOB)) AS bytes FROM shards WHERE kind=? AND key=?").get(kind, key) as { bytes?: unknown } | undefined;
      if (typeof size?.bytes !== "number" || size.bytes > MAX_SHARD_BYTES) {
        if (size) this.database.prepare("DELETE FROM shards WHERE kind=? AND key=?").run(kind, key);
        return null;
      }
      const row = this.database.prepare("SELECT payload FROM shards WHERE kind=? AND key=?").get(kind, key) as { payload?: unknown } | undefined;
      if (!row || typeof row.payload !== "string") return null;
      try { return JSON.parse(row.payload) as T; }
      catch { this.database.prepare("DELETE FROM shards WHERE kind=? AND key=?").run(kind, key); return null; }
    } catch {
      // Cache availability has no authority over source-derived graph facts.
      return null;
    }
  }

  write(kind: "syntax" | "symbol", key: string, value: unknown): void {
    const payload = serializeBoundedShard(value);
    if (payload === null) return;
    // A full or contended cache is a miss, never an analysis failure. INSERT
    // remains content-addressed; a concurrent writer can only win the same
    // exact key, and neither result changes the graph's source-derived facts.
    try { this.database.prepare("INSERT OR IGNORE INTO shards(kind,key,payload,created_at) VALUES(?,?,?,?)").run(kind, key, payload, Date.now()); }
    catch { /* cache capacity or I/O failure: rebuild without persistence */ }
  }

  /** Retain enough for the current large monorepo plus one analyzer/source
   * generation. Pruning is generation-agnostic and never affects correctness:
   * an evicted shard is deterministically rebuilt from frozen source. */
  prune(maximumRows = 180_000, retainedRows = 140_000): void {
    try {
      const row = this.database.prepare("SELECT count,bytes FROM shard_usage WHERE id=1").get() as { count?: unknown; bytes?: unknown } | undefined;
      const count = typeof row?.count === "number" ? row.count : Number(row?.count ?? 0);
      const bytes = typeof row?.bytes === "number" ? row.bytes : Number(row?.bytes ?? 0);
      const removeRows = count > maximumRows ? Math.max(0, count - retainedRows) : 0;
      const removeBytes = bytes > MAX_CACHE_PAYLOAD_BYTES ? Math.max(0, bytes - RETAINED_CACHE_PAYLOAD_BYTES) : 0;
      if (removeRows || removeBytes) {
        // Remove the oldest rows needed by either budget in one transaction.
        // An evicted shard is rebuilt from the frozen source and cannot alter
        // the graph; an unavailable cache therefore remains a safe miss.
        this.database.prepare("DELETE FROM shards WHERE (kind,key) IN (SELECT kind,key FROM (SELECT kind,key,length(CAST(payload AS BLOB)) AS payload_bytes,ROW_NUMBER() OVER (ORDER BY created_at ASC,kind ASC,key ASC) AS ordinal,SUM(length(CAST(payload AS BLOB))) OVER (ORDER BY created_at ASC,kind ASC,key ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS cumulative FROM shards) WHERE ordinal <= ? OR cumulative - payload_bytes < ?)").run(removeRows, removeBytes);
      }
      this.database.exec("PRAGMA optimize;");
    } catch {
      // Retention pressure must not turn a graph build into a false failure.
    }
  }

  close(): void { this.database.close(); }
}

/** Return no payload before JSON.stringify can allocate an oversized encoded
 * copy. The final byte check catches JSON escaping/punctuation exactly. */
function serializeBoundedShard(value: unknown): string | null {
  let estimatedBytes = 0, exceeded = false;
  const account = (text: string, overhead: number): void => {
    estimatedBytes += Buffer.byteLength(text, "utf8") + overhead;
    if (estimatedBytes > MAX_SHARD_BYTES) exceeded = true;
  };
  let payload: string | undefined;
  try {
    payload = JSON.stringify(value, (key, item) => {
      account(key, 8);
      if (typeof item === "string") account(item, 8);
      else if (typeof item === "number") estimatedBytes += 24;
      else if (typeof item === "boolean") estimatedBytes += 5;
      else if (item === null) estimatedBytes += 4;
      if (estimatedBytes > MAX_SHARD_BYTES) { exceeded = true; throw new Error("Nerve shard exceeds retention limit"); }
      return item;
    });
  } catch (error) {
    if (exceeded) return null;
    throw error;
  }
  if (payload === undefined || Buffer.byteLength(payload, "utf8") > MAX_SHARD_BYTES) return null;
  return payload;
}
