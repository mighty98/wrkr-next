import { createHash } from "node:crypto";
import { admitMockPayload } from "./mock-policy.mjs";
/** Legacy receipts fail closed as unknown coverage debt. */
export function simulationBoundaryDebt(value) {
    if (!value)
        return [];
    if (value.blockedBoundaries)
        return structuredClone(value.blockedBoundaries);
    return value.unexpected.length ? [{
            channel: "http", method: "UNKNOWN", target: "retained-v1-receipt", authority: "unknown",
            reason: "missing-contract", occurrences: value.unexpected.length,
        }] : [];
}
export function simulationHasApplicationDebt(value) {
    return simulationBoundaryDebt(value).some(item => item.authority !== "external");
}
const permissionNames = new Set(["clipboard-read", "clipboard-write", "geolocation", "notifications", "camera", "microphone", "midi", "background-sync", "accelerometer", "gyroscope", "magnetometer"]);
const headerNames = new Set([
    "content-type", "cache-control", "etag", "last-modified", "retry-after", "content-language", "content-disposition",
    // Internal provenance only. These make a controlled response and a
    // fail-closed boundary observable without admitting arbitrary target-owned
    // headers into generated simulations.
    "x-qa-world", "x-qa-sandbox",
]);
export function validateBrowserSimulation(value) {
    if (!value || value.schemaVersion !== 1 || !["source-schema", "accepted-case", "captured-real"].includes(value.origin)
        || !/^[a-f0-9]{64}$/u.test(value.contractDigest) || !Array.isArray(value.http) || value.http.length > 64
        || !Array.isArray(value.sockets) || value.sockets.length > 16 || !Array.isArray(value.permissions) || value.permissions.length > permissionNames.size
        || !Array.isArray(value.apis) || value.apis.length > 8)
        throw new Error("Browser simulation identity or bounds are invalid.");
    const ids = new Set();
    const http = value.http.map(item => {
        identity(item.id, ids);
        const method = item.method.toUpperCase();
        const origin = item.origin === undefined || item.origin === null ? null : safeOrigin(item.origin);
        if (!/^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/u.test(method) || !safePath(item.path)
            || item.requestBodyDigest !== null && !/^[a-f0-9]{64}$/u.test(item.requestBodyDigest)
            || !Array.isArray(item.outcomes) || item.outcomes.length < 1 || item.outcomes.length > 20)
            throw new Error(`HTTP simulation is invalid: ${item.id}`);
        return { id: item.id, method, origin, path: item.path, requestBodyDigest: item.requestBodyDigest, outcomes: item.outcomes.map(outcome => simulationOutcome(outcome, value.origin)) };
    });
    const sockets = value.sockets.map(item => {
        identity(item.id, ids);
        if (!safePath(item.path) || !Array.isArray(item.exchanges) || item.exchanges.length < 1 || item.exchanges.length > 32)
            throw new Error(`WebSocket simulation is invalid: ${item.id}`);
        const exchanges = item.exchanges.map(exchange => {
            if (!safeMessage(exchange.receive) || !Array.isArray(exchange.send) || exchange.send.length > 16 || exchange.send.some(message => !safeMessage(message))
                || exchange.close !== null && (!Number.isInteger(exchange.close.code) || exchange.close.code < 1_000 || exchange.close.code > 4_999 || !safeReason(exchange.close.reason)))
                throw new Error(`WebSocket exchange is invalid: ${item.id}`);
            return structuredClone(exchange);
        });
        return { id: item.id, path: item.path, exchanges };
    });
    const seenPermissions = new Set();
    const permissions = value.permissions.map(item => {
        if (!permissionNames.has(item.name) || seenPermissions.has(item.name) || (item.state !== "granted" && item.state !== "denied"))
            throw new Error("Browser simulation permission is invalid or duplicated.");
        seenPermissions.add(item.name);
        return { ...item };
    });
    const geolocation = value.geolocation === null ? null : validateGeolocation(value.geolocation);
    if (geolocation && !permissions.some(item => item.name === "geolocation" && item.state === "granted"))
        throw new Error("Simulated geolocation requires granted geolocation permission.");
    const clock = value.clock === null ? null : { now: exactTime(value.clock.now) };
    const apiNames = new Set();
    const apis = value.apis.map(item => {
        if (apiNames.has(item.api))
            throw new Error("Browser API simulation is duplicated.");
        apiNames.add(item.api);
        if (item.api === "battery") {
            if (typeof item.charging !== "boolean" || !bounded(item.level, 0, 1) || !bounded(item.chargingTime, 0, 1e9) || !bounded(item.dischargingTime, 0, 1e9))
                throw new Error("Battery simulation is invalid.");
            return structuredClone(item);
        }
        if (item.api !== "clipboard" || typeof item.writable !== "boolean" || typeof item.readText !== "string" || Buffer.byteLength(item.readText) > 64 * 1024)
            throw new Error("Clipboard simulation is invalid.");
        admitMockPayload(value.origin, item.readText);
        return structuredClone(item);
    });
    const fallback = value.fallback === null || value.fallback === undefined ? null : simulationOutcome(value.fallback, value.origin);
    if (fallback && !value.strict)
        throw new Error("A browser simulation fallback requires strict boundary ownership.");
    const plan = {
        schemaVersion: 1, origin: value.origin, contractDigest: value.contractDigest,
        ...(value.strict ? { strict: true } : {}), ...(fallback ? { fallback } : {}), http, sockets, clock, permissions, geolocation, apis,
    };
    if (Buffer.byteLength(JSON.stringify(plan)) > 1024 * 1024)
        throw new Error("Browser simulation plan exceeds 1 MiB.");
    return structuredClone(plan);
}
export function browserSimulationDigest(value) {
    return createHash("sha256").update(canonical(validateBrowserSimulation(value))).digest("hex");
}
function simulationOutcome(value, origin) {
    if (!value || !Number.isInteger(value.delayMs) || value.delayMs < 0 || value.delayMs > 30_000)
        throw new Error("Simulation outcome delay is invalid.");
    if (value.kind === "abort") {
        if (!["failed", "timedout", "connectionrefused"].includes(value.failure))
            throw new Error("Simulation abort outcome is invalid.");
        return { kind: "abort", failure: value.failure, delayMs: value.delayMs };
    }
    if (value.kind !== "response" || !Number.isInteger(value.status) || value.status < 100 || value.status > 599 || !record(value.headers))
        throw new Error("Simulation response is invalid.");
    const headers = {};
    for (const [rawName, rawValue] of Object.entries(value.headers)) {
        const name = rawName.toLowerCase();
        if (!headerNames.has(name) || typeof rawValue !== "string" || rawValue.length > 2_000 || /[\r\n]/u.test(rawValue))
            throw new Error(`Simulation response header is invalid: ${rawName}`);
        headers[name] = rawValue;
    }
    return { kind: "response", status: value.status, headers, body: admitMockPayload(origin, value.body), delayMs: value.delayMs };
}
function validateGeolocation(value) {
    if (!bounded(value.latitude, -90, 90) || !bounded(value.longitude, -180, 180) || !bounded(value.accuracy, 0, 100_000))
        throw new Error("Geolocation simulation is invalid.");
    return { ...value };
}
function identity(value, values) { if (!/^[a-z][a-z0-9.-]{1,79}$/u.test(value) || values.has(value))
    throw new Error("Browser simulation id is invalid or duplicated."); values.add(value); }
function safePath(value) { return typeof value === "string" && value.startsWith("/") && !value.startsWith("//") && !value.includes("..") && !/[?#\\]/u.test(value); }
function safeOrigin(value) {
    let parsed;
    try {
        parsed = new URL(value);
    }
    catch {
        throw new Error("HTTP simulation origin is invalid.");
    }
    if (!/^https?:$/u.test(parsed.protocol) || parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash || parsed.origin !== value)
        throw new Error("HTTP simulation origin is invalid.");
    return parsed.origin;
}
function safeMessage(value) { return typeof value === "string" && Buffer.byteLength(value) <= 64 * 1024; }
function safeReason(value) { return typeof value === "string" && value.length <= 120 && !/[\u0000-\u001f]/u.test(value); }
function exactTime(value) { const time = new Date(value); if (!value || Number.isNaN(time.getTime()))
    throw new Error("Browser simulation clock is invalid."); return time.toISOString(); }
function bounded(value, minimum, maximum) { return Number.isFinite(value) && value >= minimum && value <= maximum; }
function record(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
function canonical(value) { if (Array.isArray(value))
    return `[${value.map(canonical).join(",")}]`; if (record(value))
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`; return JSON.stringify(value) ?? "null"; }

/** This mode proves the application, not the provider. Only the accepted graph
 * authorizes synthetic external HTTP responses; labels are never provenance. */
export function admitOwnedBrowserSimulation(value, origin) {
 const plan=validateBrowserSimulation(value);
 if(plan.origin!=='accepted-case'||plan.fallback||!plan.strict||!plan.http.length||plan.sockets.length||plan.clock||plan.permissions.length||plan.geolocation||plan.apis.length)throw Error('Owned browser requires reviewed synthetic external HTTP cuts only');
 const seen=new Set();
 for(const cut of plan.http){const coordinate=`${cut.method} ${cut.origin}${cut.path}`;
  if(!cut.origin||cut.origin===origin||seen.has(coordinate)||cut.requestBodyDigest===null)throw Error('Browser cut must bind a unique external HTTP request and body digest');seen.add(coordinate);
 }
 return plan;
}
/** Independently derive cut membership, order and synthetic fidelity. */
export function verifyOwnedBrowserSimulation(value, receipt, origin) {
 if(value==null){if(receipt!=null)throw Error('Unrequested browser simulation');return [];}
 const plan=admitOwnedBrowserSimulation(value,origin);
 if(!receipt||receipt.schemaVersion!==1||receipt.planDigest!==browserSimulationDigest(plan)||!Array.isArray(receipt.calls)||receipt.calls.length>1280||!Array.isArray(receipt.installed)||receipt.installed.length||!Array.isArray(receipt.unexpected)||receipt.unexpected.length||!Array.isArray(receipt.blockedBoundaries)||receipt.blockedBoundaries.length||!Array.isArray(receipt.unused)||receipt.unused.length)throw Error('Browser simulation has unverified or incomplete boundaries');
 const counts=new Map();
 for(const event of receipt.calls){const cut=plan.http.find(c=>c.id===event.id),sequence=(counts.get(event.id)??0)+1,outcome=cut?.outcomes[sequence-1];
  if(!cut||!outcome||event.channel!=='http'||event.sequence!==sequence||event.requestDigest!==cut.requestBodyDigest||event.outcomeDigest!==createHash('sha256').update(JSON.stringify(outcome)).digest('hex'))throw Error('Browser synthetic invocation differs from reviewed cut');counts.set(cut.id,sequence);
 }
 return plan.http.map(cut=>{const calls=counts.get(cut.id)??0;if(!calls)throw Error('Reviewed browser cut was not invoked');return {id:cut.id,authority:cut.origin,method:cut.method,path:cut.path,calls,fidelity:'simulated',basis:'accepted-case',planDigest:receipt.planDigest};});
}
