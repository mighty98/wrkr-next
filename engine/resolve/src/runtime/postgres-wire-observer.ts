import { createServer, createConnection, type Socket } from "node:net";
import { createHash } from "node:crypto";

type Phase = "before" | "invocation" | "after";
type Event = { direction: "frontend" | "backend"; type: string; phase: Phase; sqlSha256?: string; transaction?: string; sqlState?: string };
type Session = { id: number; backendPid: number | null; closed: boolean; events: Event[]; gaps: string[]; frontendBytes: number; backendBytes: number };
const hash = (value: Buffer) => createHash("sha256").update(value).digest("hex");
const cstring = (body: Buffer, offset = 0): [Buffer, number] => {
  const end = body.indexOf(0, offset);
  if (end < 0) throw new Error("PostgreSQL message lacks its string terminator.");
  return [body.subarray(offset, end), end + 1];
};

/** Transparent, bounded protocol observation of one owned loopback service.
 * Never records authentication payloads, bind values, data rows or cancel keys.
 * Phases concern message dispatch, not internal function attribution or commit.
 * TLS/GSS is forwarded without downgrade and makes protocol evidence opaque. */
export async function startPostgresWireObserver(port: number) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid owned PostgreSQL port.");
  let phase: Phase = "before", count = 0, eventCount = 0;
  const collectorGaps: string[] = [];
  const sessions: Session[] = [], sockets = new Set<Socket>(), boundaries: Array<{ phase: Phase; pendingSessionIds: number[] }> = [];
  const buffers = new Map<number, () => boolean>();
  const server = createServer(client => {
    if (++count > 128) { client.destroy(); return; }
    const upstream = createConnection({ host: "127.0.0.1", port });
    const session: Session = { id: count, backendPid: null, closed: false, events: [], gaps: [], frontendBytes: 0, backendBytes: 0 };
    sessions.push(session);
    sockets.add(client); sockets.add(upstream);
    let front: Buffer = Buffer.alloc(0), back: Buffer = Buffer.alloc(0), startup = true, negotiation = false, opaque = false;
    let ready = false;
    const statements = new Map<string, string>(), portals = new Map<string, string>();
    const gap = (reason: string) => { if (!session.gaps.includes(reason)) session.gaps.push(reason); };
    buffers.set(session.id, () => front.length > 0 || back.length > 0 || !ready);
    const emit = (event: Event) => {
      if (++eventCount > 20000) { gap("Protocol event bound exceeded; remaining evidence is incomplete."); opaque = true; return; }
      session.events.push(event);
    };
    const frame = (direction: Event["direction"], type: string, body: Buffer) => {
      const event: Event = { direction, type, phase };
      if (direction === "frontend") {
        if (type === "Q") { event.sqlSha256 = hash(cstring(body)[0]); portals.delete(""); ready = false; }
        else if (type === "P") {
          const [name, next] = cstring(body), [sql] = cstring(body, next);
          event.sqlSha256 = hash(sql); statements.set(name.toString("hex"), event.sqlSha256); ready = false;
        } else if (type === "B") {
          const [portal, next] = cstring(body), [statement] = cstring(body, next);
          const sql = statements.get(statement.toString("hex"));
          if (sql) portals.set(portal.toString("hex"), sql);
          else { portals.delete(portal.toString("hex")); gap("Bind references an unobserved prepared statement."); }
          ready = false;
        } else if (type === "E") {
          const sql = portals.get(cstring(body)[0].toString("hex"));
          if (sql) event.sqlSha256 = sql; else gap("Execute references an unobserved bound portal.");
          ready = false;
        } else if (type === "C") {
          const key = cstring(body, 1)[0].toString("hex");
          if (body[0] === 83) statements.delete(key); else if (body[0] === 80) portals.delete(key);
          ready = false;
        } else if (["D", "F", "S", "d", "c", "f"].includes(type)) ready = false;
        // Do not retain password/SASL/CopyData bodies (or their hashes).
        if (["Q", "P", "B", "E", "C", "D", "F", "S", "H", "X", "c", "f"].includes(type)) emit(event);
      } else {
        if (type === "K") {
          if (body.length < 8) throw new Error("Truncated PostgreSQL backend identity.");
          const pid = body.readInt32BE(0);
          if (pid < 1 || session.backendPid !== null && session.backendPid !== pid) throw new Error("PostgreSQL backend identity changed.");
          session.backendPid = pid; // Never retain the cancel secret after PID.
        } else if (type === "Z") {
          if (body.length !== 1 || ![73, 84, 69].includes(body[0]!)) throw new Error("Invalid ReadyForQuery status.");
          event.transaction = body.toString("ascii"); ready = true;
          if (body[0] === 73) portals.clear();
        } else if (type === "E") {
          for (let offset = 0; offset < body.length && body[offset] !== 0;) {
            const field = body[offset++]!, [value, next] = cstring(body, offset); offset = next;
            if (field === 67 && /^[A-Z0-9]{5}$/u.test(value.toString("ascii"))) event.sqlState = value.toString("ascii");
          }
        }
        if (["Z", "C", "E", "1", "2", "3", "s", "I", "G", "H", "W"].includes(type)) emit(event);
      }
      if (statements.size > 4096 || portals.size > 4096) throw new Error("PostgreSQL prepared-handle observation bound exceeded.");
    };
    const observe = (direction: Event["direction"], chunk: Buffer) => {
      if (direction === "frontend") session.frontendBytes += chunk.length; else session.backendBytes += chunk.length;
      if (opaque) return;
      try {
        let data: Buffer = Buffer.concat([direction === "frontend" ? front : back, chunk]);
        if (direction === "backend" && negotiation && data.length) {
          negotiation = false;
          if (data[0] !== 78) { gap("Encrypted or unsupported negotiated transport; payloads are forwarded but not interpreted."); opaque = true; front = back = Buffer.alloc(0); return; }
          data = data.subarray(1);
        }
        while (data.length) {
          const initial = direction === "frontend" && startup;
          if (data.length < (initial ? 4 : 5)) break;
          const length = data.readInt32BE(initial ? 0 : 1), total = length + (initial ? 0 : 1);
          if (length < (initial ? 8 : 4) || total > 2_000_000) throw new Error("PostgreSQL frame length is invalid or exceeds the observation bound.");
          if (data.length < total) break;
          if (initial) {
            const code = data.readInt32BE(4);
            if (code === 80877103 || code === 80877104) negotiation = true;
            else if (code === 80877102) { gap("Cancellation connection has no ordinary statement/session evidence."); opaque = true; }
            else if (code === 196608 || code === 196609 || code === 196610) startup = false;
            else throw new Error("Unsupported PostgreSQL startup protocol.");
          } else frame(direction, String.fromCharCode(data[0]!), data.subarray(5, total));
          data = data.subarray(total);
          if (opaque) { data = Buffer.alloc(0); break; }
        }
        if (direction === "frontend") front = data; else back = data;
      } catch (error) {
        gap(error instanceof Error ? error.message : String(error)); opaque = true; front = back = Buffer.alloc(0);
      }
    };
    // Node pipe preserves bytes and backpressure. Observation never substitutes
    // a server response, rewrites authentication, or changes TLS negotiation.
    client.on("data", chunk => observe("frontend", Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    upstream.on("data", chunk => observe("backend", Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    client.pipe(upstream); upstream.pipe(client);
    client.on("error", () => { gap("Client transport error."); upstream.destroy(); });
    upstream.on("error", () => { gap("Upstream transport error."); client.destroy(); });
    client.on("close", () => { sockets.delete(client); upstream.destroy(); });
    upstream.on("close", () => {
      sockets.delete(upstream); client.destroy(); session.closed = true;
      if (front.length || back.length) gap("Connection closed with a partial observed frame.");
      buffers.delete(session.id);
    });
  });
  server.on("error", () => { collectorGaps.push("Protocol observer listener failed."); });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); }); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Owned PostgreSQL observer did not bind loopback.");
  return {
    port: address.port,
    boundary(next: "invocation" | "after") {
      if (next === "invocation" ? phase !== "before" : phase !== "invocation") throw new Error("Invalid PostgreSQL observation phase transition.");
      boundaries.push({ phase: next, pendingSessionIds: [...buffers].filter(([, pending]) => pending()).map(([id]) => id) });
      phase = next;
    },
    observation() {
      return { schemaVersion: 1, claim: "owned-loopback-protocol-dispatch-phases", certifies: false,
        upstream: { host: "127.0.0.1", port }, boundaries, sessions,
        gaps: [...collectorGaps, ...(count > 128 ? ["Connection count exceeded the observation bound."] : []), ...(phase !== "after" ? ["Invocation boundaries did not complete."] : [])],
        note: "Dispatch phase is not internal callable attribution. ReadyForQuery is protocol synchronization, not evidence that all background work is quiescent. Independent state observations prove stored outcomes. No absence-of-egress or exhaustive database activity claim is made." };
    },
    async close() {
      for (const session of sessions) if (!session.closed) session.gaps.push("Supervisor closed a transport that had not naturally settled.");
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}
