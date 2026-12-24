import { createHash } from "node:crypto";
import { z } from "zod";
import type { ManagedServiceRecipe } from "./managed-service.js";
import { extractSqlLineage } from "./sql-lineage.js";
import type { NodeDebuggerObservation } from "./node-debugger-observer.js";

const rowSchema = z.object({
  timestamp: z.string(), pid: z.number().int().positive(), session_id: z.string(),
  line_num: z.number().int().positive(), message: z.string(),
  application_name: z.string().optional(), dbname: z.string().optional(),
  error_severity: z.string().optional(), state_code: z.string().optional(),
}).passthrough();

/** Same logical step, same application-visible label on base/fixed/replay.
 * Different steps cannot accidentally collect each other's earlier sessions. */
export function postgresCompositionSessionLabel(planId: string, stepId: string): string {
  if (!/^COMP-[a-f0-9]{64}$/u.test(planId) || !/^[A-Za-z][A-Za-z0-9_-]{0,79}$/u.test(stepId)) throw new Error("Invalid frozen composition session coordinate.");
  const hash = createHash("sha256").update(`${planId}\0${stepId}`).digest("hex").slice(0, 32);
  return `resolve-${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20)}`;
}

/** Only synthetic, loopback URLs already supplied for this owned service may
 * receive a session label. Keep existing connection options and credentials. */
export function postgresObservedEnvironment(environment: Record<string, string | null>, keys: string[], recipe: ManagedServiceRecipe, label: string) {
  if (recipe.observation?.driver !== "postgres-jsonlog" || !/^resolve-[a-f0-9-]{36}$/u.test(label) || new Set(keys).size !== keys.length) throw new Error("PostgreSQL session observation requires its approved service recipe and unique connection bindings.");
  const result = { ...environment };
  for (const key of keys) {
    const raw = environment[key];
    if (typeof raw !== "string") throw new Error(`Missing explicit PostgreSQL connection environment '${key}'.`);
    const url = new URL(raw);
    if (!["postgres:", "postgresql:"].includes(url.protocol) || url.hostname !== "127.0.0.1" || Number(url.port || "5432") !== recipe.port
      || decodeURIComponent(url.username) !== recipe.syntheticEnvironment.POSTGRES_USER
      || decodeURIComponent(url.password) !== recipe.syntheticEnvironment.POSTGRES_PASSWORD
      || decodeURIComponent(url.pathname.slice(1)) !== recipe.syntheticEnvironment.POSTGRES_DB) throw new Error("Observed PostgreSQL URL is not the exact owned synthetic service endpoint.");
    if (["host", "hostaddr", "port", "dbname", "database", "service", "user", "password"].some(key => url.searchParams.has(key))) throw new Error("Observed PostgreSQL URL has an alternate endpoint or credential override.");
    url.searchParams.set("application_name", label);
    const options = url.searchParams.get("options") ?? "";
    url.searchParams.set("options", `${options} -c log_statement=all -c log_duration=on`.trim());
    result[key] = url.href;
  }
  return result;
}

/** Keep the complete session transcript, not regex-derived table authority.
 * A logged statement is an attempt, never proof that it committed. */
export function postgresSessionObservation(raw: string, label: string) {
  if (Buffer.byteLength(raw) > 2_000_000) throw new Error("PostgreSQL observation exceeded its 2 MB raw-log bound.");
  if (raw && !raw.endsWith("\n")) throw new Error("PostgreSQL collector has an incomplete final JSON record.");
  const records = raw.split("\n").filter(Boolean).map(line => rowSchema.parse(JSON.parse(line)));
  const ids = new Set(records.filter(row => row.application_name === label).map(row => row.session_id));
  const sessions = [...ids].map(id => {
    const rows = records.filter(row => row.session_id === id);
    const gaps: string[] = [];
    if (rows.some((row, index) => index > 0 && row.line_num !== rows[index - 1]!.line_num + 1)) gaps.push("Session log sequence is not contiguous.");
    if (new Set(rows.map(row => row.pid)).size !== 1) gaps.push("Session process identity changed.");
    const labeled = rows.filter(row => row.application_name === label);
    if (new Set(labeled.map(row => row.dbname).filter(Boolean)).size !== 1) gaps.push("Session database identity is missing or inconsistent.");
    if (!rows.some(row => row.message.startsWith("disconnection:"))) gaps.push("Session closure has not been observed.");
    if (rows.some(row => row.application_name && row.application_name !== label)) gaps.push("Session application label changed.");
    const statements = rows.flatMap(row => {
      const match = /^(?:statement:|execute [^:]*:)\s*([\s\S]*)$/u.exec(row.message);
      return match ? [{ lineNumber: row.line_num, sql: match[1]!, lineage: extractSqlLineage(match[1]!) }] : [];
    });
    return { sessionId: id, pid: rows[0]!.pid, database: labeled.find(row => row.dbname)?.dbname,
      records: rows, gaps,
      statementAttempts: statements.length, statements };
  });
  return { schemaVersion: 1, driver: "postgres-jsonlog", claim: "owned-source-process-database-sessions",
    label, rawSha256: createHash("sha256").update(raw).digest("hex"), rawBytes: Buffer.byteLength(raw),
    sessions, gaps: sessions.length ? sessions.flatMap(session => session.gaps) : ["No labeled database session was observed; driver options may not have been applied."],
    certifies: false,
    note: "Scope includes source-process initialization and cleanup, not only the debugger invocation window. Server statements are attempts; stored-state predicates establish effects. This does not expose trigger-internal statements, all possible readers, or exhaustive resource coverage.",
  };
}

/** Match complete ordered dispatch and server-log transcripts, never search
 * for a convenient SQL substring. A phase attaches only when backend identity,
 * every query digest and the invocation boundaries agree. */
export function correlatePostgresDispatch(wire: NonNullable<NodeDebuggerObservation["postgresWire"]>, database: ReturnType<typeof postgresSessionObservation>) {
  const gaps = [...wire.gaps, ...database.gaps];
  if (wire.claim !== "owned-loopback-protocol-dispatch-phases" || wire.schemaVersion !== 1
    || wire.boundaries.length !== 2 || wire.boundaries[0]?.phase !== "invocation" || wire.boundaries[1]?.phase !== "after") throw new Error("Protocol observation lacks its exact invocation boundaries.");
  if (wire.boundaries.some(boundary => boundary.pendingSessionIds.length)) gaps.push("Protocol work was pending across an invocation boundary; phase isolation is incomplete.");
  for (const session of wire.sessions) {
    if (!session.closed) gaps.push(`Protocol session ${session.id} was not closed before observation completed.`);
    gaps.push(...session.gaps.map(gap => `Protocol session ${session.id}: ${gap}`));
    if (session.backendPid === null || database.sessions.filter(other => other.pid === session.backendPid).length !== 1) gaps.push(`Protocol session ${session.id} has no unique independently logged backend.`);
  }
  const sessions = database.sessions.map(session => {
    const peers = wire.sessions.filter(other => other.backendPid === session.pid);
    const peer = peers.length === 1 ? peers[0] : undefined;
    const requests = peer?.events.filter(event => event.direction === "frontend" && ["Q", "E"].includes(event.type)) ?? [];
    const matched = Boolean(peer && !peer.gaps.length && requests.length === session.statements.length
      && requests.every((event, index) => event.sqlSha256 === createHash("sha256").update(session.statements[index]!.sql).digest("hex")));
    if (!matched) gaps.push(`Server session ${session.sessionId} does not exactly match one complete ordered dispatch transcript.`);
    return { sessionId: session.sessionId, backendPid: session.pid, wireSessionId: peer?.id ?? null, matched,
      statements: matched ? session.statements.map((statement, index) => ({ lineNumber: statement.lineNumber, phase: requests[index]!.phase, sqlSha256: requests[index]!.sqlSha256! })) : [] };
  });
  return { schemaVersion: 1, claim: "ordered-protocol-to-server-statement-correlation", certifies: false,
    sessions, gaps: [...new Set(gaps)],
    note: "This identifies dispatch during an observed invocation, not which internal callable issued it, trigger internals, commit effects, or unobserved/bypassing connections." };
}
