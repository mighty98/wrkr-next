import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, chmod } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";

type Status = "running" | "completed" | "failed" | "cancelled" | "interrupted";
const MAX_RUNTIME_OPERATION_RESULT_BYTES = 1_000_000;
export interface RuntimeOperation {
  schemaVersion: 1;
  id: string;
  binding: string;
  requestSha256: string;
  tool: string;
  ownerPid: number;
  ownerInstance: string;
  status: Status;
  revision: number;
  phase: string;
  createdAt: string;
  updatedAt: string;
  cancellationRequested: boolean;
  resultSha256: string | null;
  error: string | null;
  /** Completion means the tool settled, not that all run resources were reaped. */
  cleanupAuthority: "not-asserted";
}
interface Context { id: string; progress: (phase: string) => Promise<void>; signal?: AbortSignal }
const context = new AsyncLocalStorage<Context>();

/** Diagnostic progress never creates a product-evidence receipt. */
export async function reportRuntimeOperationProgress(phase: string): Promise<void> {
  checkRuntimeOperationCancellation();
  await context.getStore()?.progress(phase);
  // Resolving promises alone does not service the MCP transport. CPU-heavy
  // stages must let observation/cancellation requests reach the host.
  await yieldToEventLoop();
  // Cancellation can arrive while progress is persisted or while the event
  // loop is servicing the transport. Do not enter the next CPU-heavy phase
  // with a cancellation that has already been delivered.
  checkRuntimeOperationCancellation();
}

export function checkRuntimeOperationCancellation(): void {
  context.getStore()?.signal?.throwIfAborted();
}

export function runtimeOperationSignal(): AbortSignal | undefined {
  return context.getStore()?.signal;
}

/** Reuse cooperative graph cancellation for HTTP requests without creating a tool ledger. */
export function withRuntimeOperationSignal<T>(signal: AbortSignal | undefined, action: () => Promise<T>): Promise<T> {
  if (!signal) return action();
  signal.throwIfAborted();
  const parent = context.getStore();
  return context.run({ id: parent?.id ?? randomUUID(), progress: parent?.progress ?? (async () => undefined), signal }, action);
}

/** Transport-independent, single-writer operations. An observation timeout
 * does not cancel or repeat work. Inputs are hashed, not saved for blind replay.
 * Results retain the original tool envelope and are authenticated separately.
 * This ledger deliberately does not claim to survive loss of its process owner. */
export class RuntimeOperationLedger {
  private readonly instance = randomUUID();
  private db: DatabaseSync | null = null;
  private active: { id: string; controller: AbortController; settled: Promise<void> } | null = null;
  private directOwner: string | null = null;
  private directSettled: Promise<void> | null = null;
  private closing = false;
  private recoveryRequired = false;
  private readonly waiters = new Map<string, Set<() => void>>();
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly root: string, private readonly binding: string, private readonly key: Uint8Array) {
    if (key.byteLength < 32 || !binding.trim()) throw new Error("Operation ledger requires a host-only authentication key and owner binding.");
  }

  async initialize(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const path = join(this.root, "operations.sqlite");
    const db = new DatabaseSync(path);
    this.db = db;
    try {
      await chmod(path, 0o600);
      db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS owner (slot INTEGER PRIMARY KEY CHECK(slot=1), pid INTEGER NOT NULL, instance TEXT NOT NULL); CREATE TABLE IF NOT EXISTS unreleased_owners (instance TEXT PRIMARY KEY, pid INTEGER NOT NULL, discovered_at TEXT NOT NULL); CREATE TABLE IF NOT EXISTS operations (id TEXT PRIMARY KEY, envelope TEXT NOT NULL, result TEXT); CREATE TABLE IF NOT EXISTS events (id TEXT NOT NULL, revision INTEGER NOT NULL, envelope TEXT NOT NULL, PRIMARY KEY(id,revision));");
      db.exec("BEGIN IMMEDIATE");
      try {
        const owner = db.prepare("SELECT pid,instance FROM owner WHERE slot=1").get() as { pid: number; instance:string } | undefined;
        if (owner) {
          let alive = true;
          try { process.kill(owner.pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") alive = false; }
          if (alive) throw new Error("Operation ledger still belongs to another live or unverified runtime owner.");
          // Tool settlement is not resource cleanup. A reconnect must not
          // erase the missing acknowledgement even if every tool completed.
          db.prepare("INSERT OR IGNORE INTO unreleased_owners(instance,pid,discovered_at) VALUES(?,?,?)").run(owner.instance,owner.pid,new Date().toISOString());
        }
        this.recoveryRequired=Boolean(db.prepare("SELECT instance FROM unreleased_owners LIMIT 1").get());
        db.prepare("INSERT OR REPLACE INTO owner(slot,pid,instance) VALUES(1,?,?)").run(process.pid, this.instance);
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    for (const row of db.prepare("SELECT id FROM operations").all()) {
      const operation = await this.read(String(row.id));
      if (operation.status !== "running") { if (operation.status === "interrupted") this.recoveryRequired = true; continue; }
      operation.status = "interrupted";
      operation.phase = "recovery-required";
      operation.error = "Runtime owner disappeared before settlement. Effects and resource cleanup are unverified; do not replay automatically.";
      this.recoveryRequired = true;
      await this.publish(operation);
    }
    } catch (error) { db.prepare("DELETE FROM owner WHERE instance=?").run(this.instance); db.close(); this.db = null; throw error; }
  }

  async exclusive<T>(work: () => Promise<T>): Promise<T> {
    const inherited = context.getStore()?.id;
    if (inherited && (this.active?.id === inherited || this.directOwner === inherited)) return await work();
    this.assertAvailable();
    const id = `direct:${randomUUID()}`;
    this.directOwner = id;
    let settle!: () => void;
    this.directSettled = new Promise<void>(resolve => { settle = resolve; });
    try { return await context.run({ id, progress: async () => undefined }, work); }
    finally { this.directOwner = null; this.directSettled = null; settle(); }
  }

  async start<T>(input: { idempotencyKey: string; tool: string; arguments: unknown }, work: (signal: AbortSignal) => Promise<{ ok: boolean; value: T; error?: string }>): Promise<RuntimeOperation> {
    if (!input.idempotencyKey.trim() || input.idempotencyKey.length > 200) throw new Error("Operation idempotency key must contain 1–200 characters.");
    const id = `OP-${hash(input.idempotencyKey)}`, requestSha256 = hash(canonical({ binding: this.binding, tool: input.tool, arguments: input.arguments }));
    const existing = await this.readOptional(id);
    if (existing) {
      if (existing.requestSha256 !== requestSha256) throw new Error("Operation idempotency key already belongs to a different request.");
      return existing;
    }
    this.assertAvailable();
    const controller = new AbortController();
    let settle!: () => void;
    const settled = new Promise<void>(resolve => { settle = resolve; });
    this.active = { id, controller, settled };
    const now = new Date().toISOString();
    const operation: RuntimeOperation = { schemaVersion: 1, id, binding: this.binding, requestSha256, tool: input.tool, ownerPid: process.pid, ownerInstance: this.instance, status: "running", revision: 0, phase: "accepted", createdAt: now, updatedAt: now, cancellationRequested: false, resultSha256: null, error: null, cleanupAuthority: "not-asserted" };
    try { await this.publish(operation); }
    catch (error) { this.active = null; settle(); throw error; }
    // Capture the accepted revision before work can update it. Scheduling is
    // independent of the initiating RPC's cancellation signal.
    const accepted = structuredClone(operation);
    let progressPublishedAt = -Infinity;
    let pendingProgress: ReturnType<typeof setTimeout> | undefined;
    setImmediate(() => { void context.run({ id, signal: controller.signal, progress: async phase => {
      if (operation.status !== "running") return;
      if (!phase.trim() || phase.length > 300) throw new Error("Operation phase is invalid.");
      // Import walkers can report thousands of diagnostics per second. These
      // are sampled progress, not proof receipts: a signed SQLite transaction
      // for each import makes observation dominate the work being observed.
      // Keep the newest phase in memory, persist at most 10 progress samples/s,
      // and flush the trailing sample even if the next stage is a long wait.
      // and always persist acceptance, cancellation and terminal results through
      // their existing paths. The caller still yields on every report.
      operation.phase = phase;
      const now = performance.now();
      if (now - progressPublishedAt < 100) {
        pendingProgress ??= setTimeout(() => {
          pendingProgress = undefined;
          if (operation.status !== "running") return;
          progressPublishedAt = performance.now();
          void this.publish(operation).catch(() => { this.recoveryRequired = true; });
        }, Math.ceil(100 - (now - progressPublishedAt)));
        return;
      }
      if (pendingProgress) { clearTimeout(pendingProgress); pendingProgress = undefined; }
      progressPublishedAt = now;
      await this.publish(operation);
    } }, async () => {
      try {
        controller.signal.throwIfAborted();
        const outcome = await work(controller.signal);
        const body = JSON.stringify(outcome.value);
        if (body === undefined) throw new Error("Operation returned no serializable result.");
        if (Buffer.byteLength(body, "utf8") > MAX_RUNTIME_OPERATION_RESULT_BYTES) {
          throw new Error(`Operation result exceeds the ${MAX_RUNTIME_OPERATION_RESULT_BYTES.toLocaleString("en-US")} byte retention limit.`);
        }
        this.database().prepare("UPDATE operations SET result=? WHERE id=?").run(body, id);
        operation.resultSha256 = hash(body);
        // Cancellation is cooperative. A handler that completed despite a
        // request is reported as completed, never falsely labelled cancelled.
        operation.status = outcome.ok ? "completed" : "failed";
        // Stored error results settle normally; they do not enter catch. Keep
        // their bounded diagnostic in the status stream as well as the exact
        // original result, which remains separately hashed and retained.
        operation.error = outcome.ok ? null : outcome.error?.slice(0, 2_000) ?? "Tool returned an error; inspect its retained result.";
        operation.phase = "tool-settled";
      } catch (error) {
        operation.status = controller.signal.aborted && error instanceof Error && error.name === "AbortError" ? "cancelled" : "failed";
        operation.phase = "tool-settled";
        operation.error = error instanceof Error ? error.message : String(error);
      } finally {
        if (pendingProgress) clearTimeout(pendingProgress);
        try { await this.publish(operation); }
        catch { this.recoveryRequired = true; }
        this.active = null;
        settle();
      }
    }); });
    return accepted;
  }

  async get<T = unknown>(id: string): Promise<{ operation: RuntimeOperation; result: T | null }> {
    const operation = await this.read(id);
    let result: T | null = null;
    if (operation.resultSha256) {
      const row = this.database().prepare("SELECT result FROM operations WHERE id=?").get(id);
      const body = row?.result;
      if (typeof body !== "string" || hash(body) !== operation.resultSha256) throw new Error("Operation result bytes changed after settlement.");
      result = JSON.parse(body) as T;
    }
    return { operation, result };
  }

  async activeOperation(): Promise<RuntimeOperation | null> {
    return this.active ? await this.read(this.active.id) : null;
  }

  /** Coalesce diagnostic revisions for model callers; the ordinary revision
   * stream stays available to UI/non-model observers. The original observation
   * deadline is monotonic and is never renewed by progress. */
  async waitUntilSettled(id: string, waitMs: number, signal?: AbortSignal): Promise<Awaited<ReturnType<RuntimeOperationLedger["get"]>>> {
    if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 60_000) throw new Error("Invalid bounded operation observation request.");
    const deadline = performance.now() + waitMs;
    let observed = await this.get(id);
    while (observed.operation.status === "running" && !signal?.aborted) {
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) break;
      observed = await this.wait(id, observed.operation.revision, Math.min(15_000, remaining), signal);
    }
    return observed;
  }

  async wait(id: string, afterRevision: number, waitMs: number, signal?: AbortSignal): Promise<Awaited<ReturnType<RuntimeOperationLedger["get"]>>> {
    if (!Number.isSafeInteger(afterRevision) || afterRevision < 0 || !Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 15_000) throw new Error("Invalid bounded operation observation request.");
    const initial = await this.get(id);
    if (initial.operation.status !== "running" || initial.operation.revision > afterRevision || waitMs === 0) return initial;
    await new Promise<void>(resolve => {
      const listeners = this.waiters.get(id) ?? new Set<() => void>();
      this.waiters.set(id, listeners);
      const done = (): void => { clearTimeout(timer); listeners.delete(done); if (!listeners.size) this.waiters.delete(id); signal?.removeEventListener("abort", done); resolve(); };
      const timer = setTimeout(done, waitMs);
      listeners.add(done); signal?.addEventListener("abort", done, { once: true });
      if (signal?.aborted) done();
      // Close the publication-between-read-and-subscribe race.
      void this.read(id).then(value => { if (value.revision > afterRevision || value.status !== "running") done(); }, done);
    });
    return await this.get(id);
  }

  async cancel(id: string): Promise<RuntimeOperation> {
    const operation = await this.read(id);
    if (operation.status !== "running") return operation;
    const active = this.active;
    if (active?.id !== id) throw new Error("Operation is not owned by this runtime; cancellation and cleanup require owner recovery.");
    // Publish intent on the same record used by progress/completion, before
    // signalling the handler. The terminal result is still determined by it.
    await context.run({ id, progress: async () => undefined }, async () => {
      await this.publish(operation, true);
    });
    if (operation.status === "running") active.controller.abort(new DOMException("Operation cancelled by request", "AbortError"));
    return operation;
  }

  async drain(): Promise<void> {
    this.closing = true;
    const active = this.active;
    if (active) { await this.cancel(active.id); await active.settled; }
    await this.directSettled;
  }

  async close(): Promise<void> {
    await this.drain();
    if (this.db) { this.db.prepare("DELETE FROM owner WHERE instance=?").run(this.instance); this.db.close(); this.db = null; }
  }

  private assertAvailable(): void {
    if (this.closing) throw new Error("Runtime is shutting down; no new operation is admitted.");
    if (this.recoveryRequired) throw new Error("An interrupted operation has unverified effects/cleanup. Owner recovery is required before new work.");
    if (this.active || this.directOwner) throw new Error(`Runtime operation ${this.active?.id ?? this.directOwner} is active. Observe it; do not start overlapping work.`);
  }
  private async readOptional(id: string): Promise<RuntimeOperation | null> {
    if (!/^OP-[a-f0-9]{64}$/u.test(id)) throw new Error("Invalid runtime operation id.");
    return this.database().prepare("SELECT id FROM operations WHERE id=?").get(id) ? await this.read(id) : null;
  }
  private async read(id: string): Promise<RuntimeOperation> {
    if (!/^OP-[a-f0-9]{64}$/u.test(id)) throw new Error("Invalid runtime operation id.");
    const row = this.database().prepare("SELECT envelope FROM operations WHERE id=?").get(id);
    if (!row) throw new Error("Unknown runtime operation.");
    const envelope = JSON.parse(String(row.envelope)) as { operation: RuntimeOperation; hmacSha256: string };
    const expected = this.sign(envelope.operation);
    if (!/^[a-f0-9]{64}$/u.test(envelope.hmacSha256) || !timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(envelope.hmacSha256, "hex"))) throw new Error("Runtime operation failed host authentication.");
    if (envelope.operation.id !== id || envelope.operation.schemaVersion !== 1) throw new Error("Runtime operation belongs to another ledger coordinate.");
    return envelope.operation;
  }
  private async publish(operation: RuntimeOperation, cancellationIntentOnly = false): Promise<void> {
    // All publications serialize, including cancellation intent. Preserve any
    // already-published intent when a working copy publishes its next phase.
    const write = this.writing.then(async () => {
      const previous = await this.readOptional(operation.id);
      if (cancellationIntentOnly && previous) {
        Object.assign(operation, previous);
        if (operation.status !== "running") return;
        operation.cancellationRequested = true;
      }
      operation.cancellationRequested ||= previous?.cancellationRequested ?? false;
      operation.revision = (previous?.revision ?? 0) + 1;
      operation.updatedAt = new Date().toISOString();
      const snapshot = structuredClone(operation);
      const db = this.database(), envelope = JSON.stringify({ operation: snapshot, hmacSha256: this.sign(snapshot) });
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("INSERT INTO operations(id,envelope) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET envelope=excluded.envelope").run(operation.id, envelope);
        db.prepare("INSERT INTO events(id,revision,envelope) VALUES(?,?,?)").run(operation.id, snapshot.revision, envelope);
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
      for (const notify of this.waiters.get(operation.id) ?? []) notify();
    });
    this.writing = write.catch(() => undefined);
    await write;
  }
  private database(): DatabaseSync { if (!this.db) throw new Error("Operation ledger is not open."); return this.db; }
  private sign(operation: RuntimeOperation): string { return createHmac("sha256", this.key).update("resolve-runtime-operation@1\0").update(canonical(operation)).digest("hex"); }
}

function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { if (Array.isArray(value)) return value.map(stable); if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)])); return value; }
function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
