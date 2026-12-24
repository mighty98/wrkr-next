import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { lstatSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import { privateMode } from "../host-platform.js";
import { DatabaseSync } from "node:sqlite";
import type { CausalSessionV1 } from "./causal-session.js";
import { verifyExecutionWorldRunReceipt, type ExecutionWorldRunReceipt } from "./execution-world-provider.js";
import { verifyHostCausalProbeIdentity, type HostCausalProbeIdentityV1 } from "./host-causal-probe.js";
import { GUEST_SQLITE_OBSERVER_IMPLEMENTATION_SHA256 } from "./guest-sqlite-observer.js";
import type { GuestSqlitePlacementEvidenceV1 } from "./linux-process-supervisor.js";

/** A host readback of one SQLite database across one execution. The receipt
 * authenticates observed values, not the cause of their change. A host-file
 * readback has no guest mapping; the owned-Linux variant binds the path to the
 * exact held container and inspected tmpfs mount. Neither variant closes
 * Python descriptor effects, other databases, IPC, or process-world state
 * owner frontiers. */
export interface HostSqliteStateObservationV1 {
  schemaVersion: 1;
  issuer: "resolve-host-sqlite-state@1";
  scope: "one-execution-one-database-observation";
  causalCompleteness: false;
  sourceCoordinate: CausalSessionV1["sourceCoordinate"];
  sourceGrant: ActiveSourceGrant;
  executionWorldSha256: string;
  hostProbeSha256: string;
  attemptId: string;
  collectorRawSha256: string;
  guestPath: string;
  placement: { kind: "host-private-readback-unmapped" } | { kind: "owned-linux-guest"; containerName: string; containerId: string; imageDigest: string; tmpfsMount: "/tmp" | "/home/resolve"; tmpfsOptionsSha256: string; observerImplementationSha256: string };
  before: SqliteSnapshot;
  after: SqliteSnapshot;
  observedDatabaseWriteSequences: number[];
  openEffectSequences: number[];
  nonce: string;
  issuedAt: string;
  hmacSha256: string;
}

export interface SqliteSnapshot {
  status: "absent" | "present";
  schemaSha256: string | null;
  contentSha256: string | null;
  tableCount: number;
  rowCount: number;
}

export interface ActiveSourceGrant {
  tenantId: string;
  repositoryId: string;
  sourceAccessRef: string;
  generation: number;
  revision: string;
  grantReceiptDigest: string;
}

export interface HostSourceGrantReader {
  observe(identity: Pick<ActiveSourceGrant, "tenantId" | "repositoryId" | "sourceAccessRef" | "generation">): ActiveSourceGrant & { status: "active" | "revoked" };
}

/** The caller supplies an isolated, host-owned directory and performs exactly
 * one execution between the two host reads. It must keep other writers out
 * during both reads; the callback must return only after tree quiescence. The
 * returned execution receipt and probe are verified before signing. */
export async function captureHostSqliteStateObservation(input: {
  privateDirectory: string;
  databaseName: string;
  guestPath: string;
  sourceCoordinate: CausalSessionV1["sourceCoordinate"];
  sourceGrantIdentity: Pick<ActiveSourceGrant, "tenantId" | "repositoryId" | "sourceAccessRef" | "generation">;
  sourceGrants: HostSourceGrantReader;
  key: Uint8Array;
  execute: () => Promise<{ world: ExecutionWorldRunReceipt; probe: HostCausalProbeIdentityV1 }>;
}): Promise<HostSqliteStateObservationV1> {
  requireInputs(input);
  const sourceGrant = activeSourceGrant(input.sourceGrants.observe(input.sourceGrantIdentity), input.sourceCoordinate);
  const before = readHostSqliteSnapshot(input.privateDirectory, input.databaseName);
  const { world, probe } = await input.execute();
  const after = readHostSqliteSnapshot(input.privateDirectory, input.databaseName);
  if (canonical(activeSourceGrant(input.sourceGrants.observe(input.sourceGrantIdentity), input.sourceCoordinate)) !== canonical(sourceGrant)) throw new Error("Host SQLite observation source grant changed during execution.");
  const executionWorldSha256 = verifyExecutionWorldRunReceipt(world, input.key);
  const hostProbeSha256 = verifyHostCausalProbeIdentity(probe, world, input.key, input.sourceCoordinate);
  const observation = world.accessObservation;
  if (!observation || world.selection.observation !== "complete") throw new Error("SQLite state observation requires a complete authenticated host collector.");
  const observedDatabaseWriteSequences: number[] = [], openEffectSequences: number[] = [];
  for (const access of observation.accesses) {
    if (access.result !== "success" || !["write", "ipc", "state", "clock", "random", "signal", "synchronize", "connect", "dns"].includes(access.kind)) continue;
    const databaseWrite = access.kind === "write" && access.object.namespace === "world" && sqliteGuestFile(input.guestPath, access.object.name);
    (databaseWrite ? observedDatabaseWriteSequences : openEffectSequences).push(access.sequence);
  }
  if (before.contentSha256 !== after.contentSha256 && !observedDatabaseWriteSequences.length) throw new Error("SQLite state changed without a matching host-observed database write.");
  const unsigned = {
    schemaVersion: 1 as const, issuer: "resolve-host-sqlite-state@1" as const,
    scope: "one-execution-one-database-observation" as const, causalCompleteness: false as const,
    sourceCoordinate: structuredClone(input.sourceCoordinate), sourceGrant, executionWorldSha256, hostProbeSha256,
    attemptId: world.attemptId, collectorRawSha256: observation.rawSha256, guestPath: input.guestPath,
    placement: { kind: "host-private-readback-unmapped" as const },
    before, after, observedDatabaseWriteSequences, openEffectSequences,
    nonce: randomUUID(), issuedAt: new Date().toISOString(),
  };
  return { ...unsigned, hmacSha256: sign(unsigned, input.key) };
}

/** Compose two private Docker-exec readbacks from the exact held/quiescent
 * supervisor container with the later signed execution-world receipt. The
 * container's immutable ID and image are checked at each read by the
 * supervisor. This establishes placement, but still does not close other
 * effects or make a one-run observation universal. */
export function issueOwnedGuestSqliteStateObservation(input: {
  before: GuestSqlitePlacementEvidenceV1;
  after: GuestSqlitePlacementEvidenceV1;
  world: ExecutionWorldRunReceipt;
  probe: HostCausalProbeIdentityV1;
  sourceCoordinate: CausalSessionV1["sourceCoordinate"];
  sourceGrantIdentity: Pick<ActiveSourceGrant, "tenantId" | "repositoryId" | "sourceAccessRef" | "generation">;
  sourceGrants: HostSourceGrantReader;
  key: Uint8Array;
}): HostSqliteStateObservationV1 {
  if (input.key.byteLength < 32) throw new Error("Guest SQLite receipt signing key is too short.");
  const sourceGrant = activeSourceGrant(input.sourceGrants.observe(input.sourceGrantIdentity), input.sourceCoordinate);
  const executionWorldSha256 = verifyExecutionWorldRunReceipt(input.world, input.key);
  const hostProbeSha256 = verifyHostCausalProbeIdentity(input.probe, input.world, input.key, input.sourceCoordinate);
  const observation = input.world.accessObservation;
  if (!observation || input.world.selection.observation !== "complete") throw new Error("Guest SQLite receipt requires a complete authenticated host collector.");
  const { before, after } = input;
  if (before.kind !== "resolve-owned-linux-guest-sqlite@1" || after.kind !== before.kind || before.phase !== "before-exec" || after.phase !== "after-quiescence" || before.containerName !== input.world.execution.processIdentity || after.containerName !== before.containerName || !/^[a-f0-9]{64}$/u.test(before.containerId) || after.containerId !== before.containerId || !/^sha256:[a-f0-9]{64}$/u.test(before.imageDigest) || after.imageDigest !== before.imageDigest || before.guestPath !== after.guestPath || before.tmpfsMount !== (before.guestPath.startsWith("/tmp/") ? "/tmp" : "/home/resolve") || after.tmpfsMount !== before.tmpfsMount || !hex(before.tmpfsOptionsSha256) || after.tmpfsOptionsSha256 !== before.tmpfsOptionsSha256 || before.observerImplementationSha256 !== GUEST_SQLITE_OBSERVER_IMPLEMENTATION_SHA256 || after.observerImplementationSha256 !== before.observerImplementationSha256) throw new Error("Guest SQLite readbacks do not belong to the same measured held/quiescent container and private mount.");
  const { databaseWrites, openEffects } = observedEffects(observation.accesses, before.guestPath);
  if (before.snapshot.contentSha256 !== after.snapshot.contentSha256 && !databaseWrites.length) throw new Error("Guest SQLite state changed without a matching host-observed database write.");
  const unsigned = {
    schemaVersion: 1 as const, issuer: "resolve-host-sqlite-state@1" as const,
    scope: "one-execution-one-database-observation" as const, causalCompleteness: false as const,
    sourceCoordinate: structuredClone(input.sourceCoordinate), sourceGrant, executionWorldSha256, hostProbeSha256,
    attemptId: input.world.attemptId, collectorRawSha256: observation.rawSha256, guestPath: before.guestPath,
    placement: { kind: "owned-linux-guest" as const, containerName: before.containerName, containerId: before.containerId, imageDigest: before.imageDigest, tmpfsMount: before.tmpfsMount, tmpfsOptionsSha256: before.tmpfsOptionsSha256, observerImplementationSha256: before.observerImplementationSha256 },
    before: before.snapshot, after: after.snapshot, observedDatabaseWriteSequences: databaseWrites, openEffectSequences: openEffects,
    nonce: randomUUID(), issuedAt: new Date().toISOString(),
  };
  return { ...unsigned, hmacSha256: sign(unsigned, input.key) };
}

export function verifyHostSqliteStateObservation(receipt: HostSqliteStateObservationV1, world: ExecutionWorldRunReceipt, probe: HostCausalProbeIdentityV1, key: Uint8Array, sourceCoordinate: CausalSessionV1["sourceCoordinate"], sourceGrants: HostSourceGrantReader): string {
  if (key.byteLength < 32 || receipt.schemaVersion !== 1 || receipt.issuer !== "resolve-host-sqlite-state@1" || receipt.scope !== "one-execution-one-database-observation" || receipt.causalCompleteness !== false || !hex(receipt.hmacSha256) || !Number.isFinite(Date.parse(receipt.issuedAt))) throw new Error("Host SQLite state receipt is malformed or claims causal completeness.");
  const executionWorldSha256 = verifyExecutionWorldRunReceipt(world, key), hostProbeSha256 = verifyHostCausalProbeIdentity(probe, world, key, sourceCoordinate);
  const { hmacSha256, ...unsigned } = receipt;
  const currentGrant = activeSourceGrant(sourceGrants.observe(receipt.sourceGrant), sourceCoordinate);
  if (!safeEqual(hmacSha256, sign(unsigned, key)) || receipt.executionWorldSha256 !== executionWorldSha256 || receipt.hostProbeSha256 !== hostProbeSha256 || receipt.attemptId !== world.attemptId || receipt.collectorRawSha256 !== world.accessObservation?.rawSha256 || canonical(receipt.sourceCoordinate) !== canonical(sourceCoordinate) || canonical(receipt.sourceGrant) !== canonical(currentGrant)) throw new Error("Host SQLite state receipt belongs to another source grant, execution, or collector.");
  if (!receipt.placement || receipt.placement.kind === "owned-linux-guest" && (receipt.placement.containerName !== world.execution.processIdentity || !/^[a-f0-9]{64}$/u.test(receipt.placement.containerId) || !/^sha256:[a-f0-9]{64}$/u.test(receipt.placement.imageDigest) || receipt.placement.tmpfsMount !== (receipt.guestPath.startsWith("/tmp/") ? "/tmp" : "/home/resolve") || !hex(receipt.placement.tmpfsOptionsSha256) || receipt.placement.observerImplementationSha256 !== GUEST_SQLITE_OBSERVER_IMPLEMENTATION_SHA256) || !["owned-linux-guest", "host-private-readback-unmapped"].includes(receipt.placement.kind)) throw new Error("Host SQLite state receipt lacks valid guest placement provenance.");
  const { databaseWrites, openEffects } = observedEffects(world.accessObservation?.accesses ?? [], receipt.guestPath);
  if (canonical(databaseWrites) !== canonical(receipt.observedDatabaseWriteSequences) || canonical(openEffects) !== canonical(receipt.openEffectSequences) || receipt.before.contentSha256 !== receipt.after.contentSha256 && !databaseWrites.length) throw new Error("Host SQLite state receipt omits an observed effect or lacks a database write.");
  return sha(canonical(receipt));
}
function observedEffects(accesses: NonNullable<ExecutionWorldRunReceipt["accessObservation"]>["accesses"], guestPath: string): { databaseWrites: number[]; openEffects: number[] } {
  const databaseWrites: number[] = [], openEffects: number[] = [];
  for (const access of accesses) {
    if (access.result !== "success" || !["write", "ipc", "state", "clock", "random", "signal", "synchronize", "connect", "dns"].includes(access.kind)) continue;
    (access.kind === "write" && access.object.namespace === "world" && sqliteGuestFile(guestPath, access.object.name) ? databaseWrites : openEffects).push(access.sequence);
  }
  return { databaseWrites, openEffects };
}

/** Read every ordinary table and its schema under a single SQLite read
 * transaction. Virtual tables, views and triggers remain unsupported because
 * their effects can escape the database or require extension code. */
export function readHostSqliteSnapshot(privateDirectory: string, databaseName: string): SqliteSnapshot {
  const databasePath = checkedDatabasePath(privateDirectory, databaseName);
  if (!existsRegular(databasePath)) {
    if (["-wal", "-shm", "-journal"].some(suffix => existsRegular(databasePath + suffix))) throw new Error("Host SQLite observation found orphaned journal or WAL state.");
    return { status: "absent", schemaSha256: null, contentSha256: null, tableCount: 0, rowCount: 0 };
  }
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN;");
    const schema = db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE type IN ('table','index','view','trigger') ORDER BY type, name").all() as Array<{ type: string; name: string; sql: string | null }>;
    if (schema.length > 64 || schema.some(item => !["table", "index"].includes(item.type) || item.type === "table" && (!item.sql || /^CREATE\s+VIRTUAL\s+TABLE\b/iu.test(item.sql)))) throw new Error("SQLite state exceeds the supported ordinary-table domain.");
    const tables = schema.filter(item => item.type === "table");
    const rows: Array<{ table: string; values: string[] }> = [];
    let rowCount = 0, byteCount = 0;
    for (const table of tables) {
      const values: string[] = [];
      for (const row of db.prepare(`SELECT * FROM "${table.name.replaceAll('"', '""')}"`).iterate()) {
        if (++rowCount > 10_000) throw new Error("SQLite state exceeds the 10,000-row observation bound.");
        const encoded = canonical(row);
        byteCount += Buffer.byteLength(encoded);
        if (byteCount > 4_000_000) throw new Error("SQLite state exceeds the four-megabyte observation bound.");
        values.push(sha(encoded));
      }
      rows.push({ table: table.name, values: values.sort() });
    }
    db.exec("COMMIT;");
    return { status: "present", schemaSha256: sha(canonical(schema)), contentSha256: sha(canonical({ schema, rows })), tableCount: tables.length, rowCount };
  } finally { db.close(); }
}

function requireInputs(input: Parameters<typeof captureHostSqliteStateObservation>[0]): void {
  if (input.key.byteLength < 32 || !hex(input.sourceCoordinate.inventorySha256) || !hex(input.sourceCoordinate.analyzerSetSha256) || !/^[a-f0-9]{40,64}$/u.test(input.sourceCoordinate.revision) || !/^\/(?:tmp|home\/resolve)\/[A-Za-z0-9_./-]+\.(?:db|sqlite|sqlite3)$/u.test(input.guestPath) || input.guestPath.split("/").includes("..")) throw new Error("Host SQLite observation lacks a bounded source, guest path, or signing key.");
  checkedDatabasePath(input.privateDirectory, input.databaseName);
}
function activeSourceGrant(value: ActiveSourceGrant & { status: "active" | "revoked" }, source: CausalSessionV1["sourceCoordinate"]): ActiveSourceGrant {
  if (!value || value.status !== "active" || ![value.tenantId, value.repositoryId, value.sourceAccessRef].every(item => typeof item === "string" && item.length > 0) || !Number.isSafeInteger(value.generation) || value.generation < 1 || value.revision !== source.revision || !/^sha256:[a-f0-9]{64}$/u.test(value.grantReceiptDigest)) throw new Error("Host SQLite observation lacks an active exact-revision source grant.");
  const { status: _status, ...grant } = value;
  return structuredClone(grant);
}
function checkedDatabasePath(directory: string, name: string): string {
  if (!isAbsolute(directory) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(?:db|sqlite|sqlite3)$/u.test(name)) throw new Error("Host SQLite observation path is invalid.");
  const root = lstatSync(directory);
  if (!root.isDirectory() || root.isSymbolicLink() || !privateMode(root)) throw new Error("Host SQLite observation requires a private non-symlink directory.");
  const path = resolve(directory, name);
  if (!path.startsWith(resolve(directory) + sep)) throw new Error("Host SQLite observation escaped its private directory.");
  for (const suffix of ["", "-wal", "-shm", "-journal"]) existsRegular(path + suffix);
  return path;
}
function existsRegular(path: string): boolean {
  try { const info = lstatSync(path); if (!info.isFile() || info.isSymbolicLink() || info.size > 16_000_000) throw new Error("Host SQLite observation found an unsupported database artifact."); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}
function sqliteGuestFile(base: string, path: string): boolean { return path === base || ["-wal", "-shm", "-journal"].some(suffix => path === base + suffix); }
function sign(value: object, key: Uint8Array): string { return createHmac("sha256", key).update("resolve:host-sqlite-state:v1\0").update(canonical(value)).digest("hex"); }
function safeEqual(left: string, right: string): boolean { return hex(left) && hex(right) && timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex")); }
function hex(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/iu.test(value); }
function sha(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { if (typeof value === "bigint") return { $sqliteInt64: value.toString() }; if (value instanceof Uint8Array) return { $sqliteBlob: Buffer.from(value).toString("base64") }; if (Array.isArray(value)) return value.map(stable); if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)])); return value; }
