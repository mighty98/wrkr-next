import { createHash } from "node:crypto";
import { assuranceDigest, canonicalAssuranceJson } from "./assurance-json.mjs";
import { validateBoundaryCoordinate } from "./boundary-inventory.mjs";

/**
 * Calibration of a network stand-in against the real provider it stands in
 * for. A stand-in (a model-authored state machine, a catalogue emulator or a
 * recorded replay) is `simulated` until a current calibration receipt shows it
 * answered the same bounded requests the way the real provider did.
 *
 * The request names the stand-in by its artifact digest and the real provider
 * by the cut's authority. Credentials are never in a request or a receipt: a
 * request may name a SecretStore reference, which the worker resolves at the
 * moment it sends the real request, and the receipt keeps only a digest of
 * that reference. HTTP and HTTPS cases are safe methods (GET, HEAD), which
 * cannot change the customer's provider state, or writes (POST, PUT, PATCH,
 * DELETE). A gRPC replay is probed with the unary call it recorded and an
 * opaque-TLS replay with the client bytes it recorded; what those do to the
 * provider is unknown, so they count as writes too. A write is probed only
 * when the request carries the customer's declaration of how it is kept off
 * live state (`writes`, see `admitCalibrationWriteDeclaration`): sent to the
 * provider's sandbox, in its test mode, or to an operation that answers
 * without applying. An undeclared write is refused before anything is sent.
 *
 * Each case is compared one of three ways, and the receipt says which:
 * `status` (the status code, or grpc-status), `shape` (status, media type and
 * the JSON type skeleton of the body; HTTP only) or `exact` (status, media
 * type and the body bytes: the gRPC response message frames, or the server
 * bytes of an opaque-TLS exchange). Receipts keep digests of what was sent and
 * compared, never request or response bodies.
 */
export const NETWORK_CALIBRATION_LIMITS = Object.freeze({ cases: 16, pathBytes: 512, requests: 64, responseBytes: 4 * 1024 * 1024, timeoutMs: 30_000, maxAgeHours: 720, bodyBytes: 64 * 1024 });
export const NETWORK_CALIBRATION_METHODS = Object.freeze(["GET", "HEAD"]);
export const NETWORK_CALIBRATION_WRITE_METHODS = Object.freeze(["POST", "PUT", "PATCH", "DELETE"]);
export const NETWORK_CALIBRATION_WRITE_MODES = Object.freeze(["sandbox", "test-mode", "dry-run"]);
export const NETWORK_CALIBRATION_PROTOCOLS = Object.freeze(["http", "https", "grpc", "tls"]);
export const NETWORK_CALIBRATION_COMPARISONS = Object.freeze(["status", "shape", "exact"]);
export const NETWORK_CALIBRATION_MODELS = Object.freeze(["state-machine", "emulator", "replay"]);
const STATUSES = Object.freeze(["matched", "diverged", "blocked"]);
const RECEIPT_STATUSES = Object.freeze(["calibrated", "diverged", "blocked"]);
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const secretReference = /^pwsecret:v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const scopeKeys = ["namespace", "worldId", "tenant", "actor", "target", "revision"];
const headerPattern = /^(?:authorization|x-api-key|api-key|x-auth-token|private-token)$/u;
const grpcMethodPattern = /^\/[A-Za-z][A-Za-z0-9_.]*\/[A-Za-z][A-Za-z0-9_]*$/u;
const markerHeaderPattern = /^[a-z][a-z0-9-]{0,63}$/u;
const reservedMarkerHeaders = /^(?:host|content-.*|transfer-encoding|connection|te|upgrade|cookie|proxy-.*|keep-alive|expect)$/u;

/** Admit a calibration request: bounded, read-only, credentials by SecretStore reference only. */
export function admitNetworkCalibrationRequest(value) {
  if (!record(value)) throw new Error("Network calibration request is invalid.");
  const fields = ["kind", "version", "subject", "cases", "credential", "maxAgeHours", "budget"];
  exact(value, Object.hasOwn(value, "writes") ? [...fields, "writes"] : fields, "network calibration request");
  if (value.kind !== "WorldsNetworkCalibrationRequest" || value.version !== 1) throw new Error("Network calibration request kind or version is invalid.");
  const subject = calibrationSubject(value.subject, "reference");
  const cases = list(value.cases, NETWORK_CALIBRATION_LIMITS.cases, "cases").map((item) => probeCase(item, subject.protocol));
  if (!cases.length) throw new Error("A network calibration needs at least one case.");
  if (new Set(cases.map((item) => item.id)).size !== cases.length) throw new Error("Network calibration case ids must be unique.");
  const writes = Object.hasOwn(value, "writes") ? admitCalibrationWriteDeclaration(value.writes, subject) : null;
  const written = cases.filter(isWrite);
  if (!written.length && writes !== null) throw new Error("A network calibration request with no write case carries no write declaration.");
  for (const item of written) if (!writes?.operations.includes(`${item.method} ${item.path}`))
    throw Object.assign(new Error(`Network calibration refuses write ${item.method} ${item.path}: write-undeclared (${writes ? `the ${writes.mode} declaration does not list it` : "the request declares no sandbox, test mode or dry run"}).`), { code: "NETWORK_CALIBRATION_WRITE_UNDECLARED" });
  if (subject.protocol === "tls" && value.credential !== null) throw new Error("An opaque-TLS calibration sends the recorded client bytes as recorded and carries no credential.");
  const credential = value.credential === null ? null : credentialReference(value.credential);
  if (!Number.isSafeInteger(value.maxAgeHours) || value.maxAgeHours < 1 || value.maxAgeHours > NETWORK_CALIBRATION_LIMITS.maxAgeHours) throw new Error("Network calibration maxAgeHours must be 1 to 720.");
  if (!record(value.budget)) throw new Error("Network calibration budget is invalid.");
  exact(value.budget, ["requests", "responseBytes", "timeoutMs"], "network calibration budget");
  const { requests, responseBytes, timeoutMs } = value.budget;
  if (!bounded(requests, 1, NETWORK_CALIBRATION_LIMITS.requests) || !bounded(responseBytes, 1, NETWORK_CALIBRATION_LIMITS.responseBytes) || !bounded(timeoutMs, 100, NETWORK_CALIBRATION_LIMITS.timeoutMs))
    throw new Error("Network calibration budget exceeds its limits.");
  if (requests < cases.length) throw new Error("Network calibration budget cannot send one real request per case.");
  const body = { kind: value.kind, version: 1, subject, cases, credential, maxAgeHours: value.maxAgeHours, budget: { requests, responseBytes, timeoutMs }, ...(writes === null ? {} : { writes }) };
  return freeze({ ...body, digest: assuranceDigest(body) });
}

/**
 * Admit the customer's declaration of the writes a calibration may probe on
 * the provider at `subject`, and how each is kept off live state:
 *
 * - `sandbox`: sent to the provider's sandbox, `authority`, a public DNS name
 *   other than the cut's own authority;
 * - `test-mode`: sent to the cut's authority with the `marker` header (gRPC
 *   metadata) that puts the provider in its test mode (not for opaque TLS,
 *   which has no header);
 * - `dry-run`: sent to the cut's authority, whose listed operations answer
 *   without applying anything (a dry-run endpoint, or a call free of side
 *   effects).
 *
 * `operations` lists each write exactly as a case sends it: `"POST
 * /v1/charges"`, `"POST /pkg.Service/Method"` for gRPC, `"STREAM *"` for an
 * opaque-TLS exchange.
 */
export function admitCalibrationWriteDeclaration(value, subject) {
  const fail = (detail) => { throw new Error(`Network calibration write declaration is invalid: ${detail}.`); };
  if (!record(value)) fail("not an object");
  if (Object.keys(value).sort().join("\0") !== ["authority", "marker", "mode", "operations"].join("\0")) fail("it has missing or unknown fields");
  if (!NETWORK_CALIBRATION_WRITE_MODES.includes(value.mode)) fail("mode must be sandbox, test-mode or dry-run");
  if ((value.mode === "sandbox") !== (value.authority !== null)) fail("a sandbox, and only a sandbox, names its authority");
  if (value.authority !== null && (!publicAuthority(value.authority) || value.authority === subject.authority)) fail("the sandbox authority must be a public DNS name with its port, other than the provider's own");
  if ((value.mode === "test-mode") !== (value.marker !== null)) fail("a test mode, and only a test mode, names its marker header");
  if (value.mode === "test-mode" && subject.protocol === "tls") fail("an opaque-TLS exchange carries no header, so it has no test-mode marker");
  if (value.marker !== null) {
    if (!record(value.marker) || Object.keys(value.marker).sort().join("\0") !== "header\0value") fail("the marker is { header, value }");
    if (!markerHeaderPattern.test(value.marker.header ?? "") || reservedMarkerHeaders.test(value.marker.header) || headerPattern.test(value.marker.header)) fail("the marker header must be a plain request header, not an authentication or transport header");
    if (typeof value.marker.value !== "string" || !/^[\x21-\x7e](?:[\x20-\x7e]{0,126}[\x21-\x7e])?$/u.test(value.marker.value)) fail("the marker value must be printable and at most 128 bytes");
  }
  if (!Array.isArray(value.operations) || !value.operations.length || value.operations.length > NETWORK_CALIBRATION_LIMITS.cases) fail(`operations must list 1 to ${NETWORK_CALIBRATION_LIMITS.cases} writes`);
  for (const operation of value.operations) {
    const named = typeof operation === "string" ? /^([A-Z]+) (\S+)$/u.exec(operation) : null;
    let valid = false;
    try { valid = Boolean(named) && isWrite(probeCase({ id: "declared", method: named[1], path: named[2], compare: "exact" }, subject.protocol)); } catch {}
    if (!valid) fail(`${String(operation).slice(0, 80)} is not a write this provider can be probed with`);
  }
  return { mode: value.mode, authority: value.authority, marker: value.marker === null ? null : { header: value.marker.header, value: value.marker.value }, operations: [...new Set(value.operations)].sort() };
}

/**
 * Where each write case of a request is sent: the case id mapped to the
 * declared mode, the authority the probe goes to and the marker it carries.
 */
export function calibrationWriteTargets(request) {
  const admitted = admitNetworkCalibrationRequest(request);
  return new Map(admitted.cases.filter(isWrite).map((item) => [item.id, { mode: admitted.writes.mode, authority: admitted.writes.authority ?? admitted.subject.authority, marker: admitted.writes.marker }]));
}

/**
 * What a calibration compares of one response, read the same way on the real
 * provider and on the stand-in: the status, the media type, a digest of the
 * JSON type skeleton (or of the media type for a body that is not JSON) and a
 * digest of the body bytes.
 */
export function calibrationObservation({ status, headers = {}, body }) {
  if (!Number.isSafeInteger(status) || status < 100 || status > 599) throw new Error("A calibration observation needs an HTTP status.");
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body ?? "");
  const mediaType = String(headers["content-type"] ?? "").split(";")[0].trim().toLowerCase().slice(0, 128) || null;
  let shape = { body: bytes.length ? "bytes" : "empty", mediaType };
  if (bytes.length && /(?:^|\+|\/)json$/u.test(mediaType ?? "")) { try { shape = jsonShape(JSON.parse(bytes.toString("utf8"))); } catch {} }
  return { status, mediaType, shapeDigest: assuranceDigest(shape), bodyDigest: `sha256:${createHash("sha256").update(bytes).digest("hex")}` };
}

/**
 * What a gRPC calibration compares of one unary response, read the same way on
 * the real provider and on the replay: the grpc-status (`status`), the media
 * type, and a digest of the response message frames. No gRPC stand-in carries
 * a message descriptor, so there is no decoded shape to compare.
 */
export function grpcCalibrationObservation({ grpcStatus, headers = {}, body }) {
  if (!Number.isSafeInteger(grpcStatus) || grpcStatus < 0 || grpcStatus > 16) throw new Error("A gRPC calibration observation needs a grpc-status from 0 to 16.");
  return byteObservation(grpcStatus, String(headers["content-type"] ?? "").split(";")[0].trim().toLowerCase().slice(0, 128) || null, body);
}

/** What an opaque-TLS calibration compares: the server bytes alone. */
export function streamCalibrationObservation({ body }) { return byteObservation(null, null, body); }

/**
 * The outcome of one case: the stand-in must answer both of its tries alike,
 * and as the real provider did. `extra` carries, for a gRPC, opaque-TLS or
 * write case, the digest of the bytes sent (`sent`) and, for a write, how it
 * was declared and where it went (`declared`: { mode, authority }).
 */
export function compareCalibrationCase(item, real, first, second, extra = {}) {
  const keys = { status: ["status"], shape: ["status", "mediaType", "shapeDigest"], exact: ["status", "mediaType", "bodyDigest"] }[item.compare];
  const pick = (observation) => Object.fromEntries(keys.map((key) => [key, observation[key]]));
  const kept = (observation) => ({ status: observation.status, mediaType: observation.mediaType, shapeDigest: observation.shapeDigest, bodyDigest: item.compare === "exact" ? observation.bodyDigest : null });
  const base = { id: item.id, method: item.method, path: item.path, compare: item.compare, real: kept(real), standIn: kept(first), ...caseExtra(extra) };
  if (canonicalAssuranceJson(pick(first)) !== canonicalAssuranceJson(pick(second))) return { ...base, status: "diverged", reason: "stand-in-nondeterministic" };
  if (canonicalAssuranceJson(pick(real)) !== canonicalAssuranceJson(pick(first))) return { ...base, status: "diverged", reason: "stand-in-differs" };
  return { ...base, status: "matched", reason: null };
}

/** A case that could not be compared. */
export function blockedCalibrationCase(item, reason, extra = {}) {
  return { id: item.id, method: item.method, path: item.path, compare: item.compare, real: null, standIn: null, ...caseExtra(extra), status: "blocked", reason: boundedReason(reason) };
}

/** Seal the receipt of one admitted request run at `calibratedAt`. */
export function sealNetworkCalibrationReceipt({ request, artifactDigest, cases, calibratedAt, used }) {
  const admitted = admitNetworkCalibrationRequest(request);
  const at = Date.parse(calibratedAt);
  if (!Number.isFinite(at)) throw new Error("Network calibration time is invalid.");
  const status = cases.some((item) => item.status === "blocked") ? "blocked" : cases.every((item) => item.status === "matched") ? "calibrated" : "diverged";
  const body = {
    kind: "WorldsNetworkCalibrationReceipt", version: 1,
    subject: { protocol: admitted.subject.protocol, authority: admitted.subject.authority, model: admitted.subject.model, artifactDigest },
    requestDigest: admitted.digest, operations: [...new Set(admitted.cases.map((item) => operationOf(item, admitted.subject.protocol)))].sort(),
    cases, status, calibratedAt: new Date(at).toISOString(), validUntil: new Date(at + admitted.maxAgeHours * 3_600_000).toISOString(),
    credential: admitted.credential === null ? null : { referenceDigest: assuranceDigest(admitted.credential.reference), header: admitted.credential.header },
    used,
  };
  return validateNetworkCalibrationReceipt({ ...body, digest: assuranceDigest(body) });
}

/** Validate a calibration receipt's shape and digest. */
export function validateNetworkCalibrationReceipt(value) {
  if (!record(value)) throw new Error("Network calibration receipt is invalid.");
  exact(value, ["kind", "version", "subject", "requestDigest", "operations", "cases", "status", "calibratedAt", "validUntil", "credential", "used", "digest"], "network calibration receipt");
  if (value.kind !== "WorldsNetworkCalibrationReceipt" || value.version !== 1) throw new Error("Network calibration receipt kind or version is invalid.");
  const subject = calibrationSubject(value.subject, "artifactDigest");
  if (!digestPattern.test(value.requestDigest ?? "")) throw new Error("Network calibration receipt request digest is invalid.");
  const operations = list(value.operations, NETWORK_CALIBRATION_LIMITS.cases, "operations");
  if (!operations.length || operations.some((item, index) => typeof item !== "string" || !(item.startsWith("/") || item === "*") || (index && operations[index - 1] >= item))) throw new Error("Network calibration receipt operations are invalid.");
  const cases = list(value.cases, NETWORK_CALIBRATION_LIMITS.cases, "cases").map((item) => caseResult(item, subject.protocol));
  if (!cases.length || canonicalAssuranceJson([...new Set(cases.map((item) => operationOf(item, subject.protocol)))].sort()) !== canonicalAssuranceJson(operations)) throw new Error("Network calibration receipt operations differ from its cases.");
  if (!RECEIPT_STATUSES.includes(value.status)) throw new Error("Network calibration receipt status is invalid.");
  const expected = cases.some((item) => item.status === "blocked") ? "blocked" : cases.every((item) => item.status === "matched") ? "calibrated" : "diverged";
  if (value.status !== expected) throw new Error("Network calibration receipt status does not follow from its cases.");
  const calibratedAt = Date.parse(value.calibratedAt), validUntil = Date.parse(value.validUntil);
  if (!Number.isFinite(calibratedAt) || !Number.isFinite(validUntil) || validUntil <= calibratedAt || validUntil - calibratedAt > NETWORK_CALIBRATION_LIMITS.maxAgeHours * 3_600_000) throw new Error("Network calibration receipt validity is invalid.");
  if (value.credential !== null) {
    if (!record(value.credential)) throw new Error("Network calibration receipt credential is invalid.");
    exact(value.credential, ["referenceDigest", "header"], "network calibration receipt credential");
    if (!digestPattern.test(value.credential.referenceDigest ?? "") || !headerPattern.test(value.credential.header ?? "")) throw new Error("Network calibration receipt credential is invalid.");
  }
  if (!record(value.used)) throw new Error("Network calibration receipt budget use is invalid.");
  exact(value.used, ["requests", "responseBytes"], "network calibration budget use");
  if (!bounded(value.used.requests, 0, NETWORK_CALIBRATION_LIMITS.requests * 3) || !bounded(value.used.responseBytes, 0, NETWORK_CALIBRATION_LIMITS.responseBytes * 3)) throw new Error("Network calibration receipt budget use is invalid.");
  const body = { kind: value.kind, version: 1, subject, requestDigest: value.requestDigest, operations: [...operations], cases, status: value.status, calibratedAt: value.calibratedAt, validUntil: value.validUntil, credential: value.credential === null ? null : { ...value.credential }, used: { ...value.used } };
  if (value.digest !== assuranceDigest(body)) throw new Error("Network calibration receipt digest does not match its content.");
  return freeze({ ...body, digest: value.digest });
}

/**
 * Whether `receipt` is a calibration of the stand-in that serves a network cut:
 * `route` names the cut's authority, protocol, model kind and artifact digest
 * and the operations it admitted. Every operation must have been probed (its
 * method too, when the operation names one); a cut that admits every path
 * (`/*`) is never calibrated, since no bounded probe covers it.
 */
export function calibrationBindsCut(receipt, { authority, protocol, model, artifactDigest, operations }) {
  const checked = validateNetworkCalibrationReceipt(receipt);
  return checked.status === "calibrated"
    && checked.subject.authority === authority && checked.subject.protocol === protocol && checked.subject.model === model && checked.subject.artifactDigest === artifactDigest
    && Array.isArray(operations) && operations.length > 0 && operations.every((operation) => probed(checked, operation));
}

/** An operation is probed when a case sent its path (a gRPC method, or `*` for an opaque-TLS stream), and its method too when it names one ("GET /v1/rates"). */
function probed(receipt, operation) {
  if (typeof operation !== "string" || operation === "/*") return false;
  const named = /^([A-Z]+) (\/\S*)$/u.exec(operation);
  return named ? receipt.cases.some((item) => item.method === named[1] && pathname(item.path) === named[2]) : receipt.operations.includes(operation);
}

/** `calibrationBindsCut`, and still current at `now`. */
export function calibrationCoversCut(receipt, route, now) {
  const at = typeof now === "number" ? now : Date.parse(now instanceof Date ? now.toISOString() : now);
  if (!Number.isFinite(at)) throw new Error("Calibration coverage needs an explicit time.");
  return calibrationBindsCut(receipt, route) && Date.parse(validateNetworkCalibrationReceipt(receipt).validUntil) > at;
}

function calibrationSubject(value, artifactKey) {
  if (!record(value)) throw new Error("Network calibration subject is invalid.");
  exact(value, ["protocol", "authority", "model", artifactKey], "network calibration subject");
  if (!NETWORK_CALIBRATION_PROTOCOLS.includes(value.protocol)) throw new Error("Network calibration probes HTTP, HTTPS, gRPC and TLS cuts only.");
  validateBoundaryCoordinate({ kind: "network", protocol: value.protocol, authority: value.authority });
  // The real provider is a public DNS name, never an address or a private name.
  if (!publicAuthority(value.authority)) throw new Error("Network calibration reaches only a public DNS name.");
  if (!NETWORK_CALIBRATION_MODELS.includes(value.model) || !digestPattern.test(value[artifactKey] ?? "")) throw new Error("Network calibration subject must name a stand-in by its digest.");
  if (["grpc", "tls"].includes(value.protocol) && value.model !== "replay") throw new Error("Network calibration probes gRPC and TLS cuts answered by recorded replays only.");
  return { protocol: value.protocol, authority: value.authority, model: value.model, [artifactKey]: value[artifactKey] };
}
/**
 * One case. HTTP(S): a method and path, with a JSON `body` for a write.
 * gRPC: `POST` to the method path (`/pkg.Service/Method`), sending the unary
 * request the replay recorded. Opaque TLS: `STREAM` `*`, sending the client
 * bytes the replay recorded, compared exactly.
 */
function probeCase(value, protocol) {
  if (!record(value)) throw new Error("Network calibration case is invalid.");
  const write = ["http", "https"].includes(protocol) && NETWORK_CALIBRATION_WRITE_METHODS.includes(value.method);
  if (Object.hasOwn(value, "body") && !write) throw new Error("Only a write calibration case carries a body.");
  exact(value, Object.hasOwn(value, "body") ? ["id", "method", "path", "compare", "body"] : ["id", "method", "path", "compare"], "network calibration case");
  if (typeof value.id !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(value.id)) throw new Error("Network calibration case id is invalid.");
  if (!NETWORK_CALIBRATION_COMPARISONS.includes(value.compare)) throw new Error("Network calibration case comparison is invalid.");
  if (protocol === "grpc") {
    if (value.method !== "POST" || typeof value.path !== "string" || !grpcMethodPattern.test(value.path) || value.path.length > NETWORK_CALIBRATION_LIMITS.pathBytes) throw new Error("A gRPC calibration case is POST to a /package.Service/Method path.");
    if (value.compare === "shape") throw new Error("A gRPC calibration compares status or exact message bytes; a decoded shape needs a message descriptor, which no gRPC stand-in carries.");
  } else if (protocol === "tls") {
    if (value.method !== "STREAM" || value.path !== "*") throw new Error("An opaque-TLS calibration case is STREAM *: the recorded client bytes.");
    if (value.compare !== "exact") throw new Error("An opaque-TLS calibration compares the exact server bytes.");
  } else {
    if (!NETWORK_CALIBRATION_METHODS.includes(value.method) && !write) throw new Error("Network calibration case method is invalid.");
    if (!casePath(value.path)) throw new Error("Network calibration case path is invalid.");
  }
  const item = { id: value.id, method: value.method, path: value.path, compare: value.compare };
  if (Object.hasOwn(value, "body")) {
    if (value.body !== null && Buffer.byteLength(JSON.stringify(value.body) ?? "") > NETWORK_CALIBRATION_LIMITS.bodyBytes) throw new Error("Network calibration case body exceeds its limit.");
    item.body = value.body === null ? null : JSON.parse(JSON.stringify(value.body));
  }
  return item;
}
/** A case that may change the provider: an HTTP write, a recorded gRPC call or a recorded opaque-TLS exchange. */
function isWrite(item) { return NETWORK_CALIBRATION_WRITE_METHODS.includes(item.method) || item.method === "STREAM"; }
function casePath(path) { return typeof path === "string" && path.startsWith("/") && !path.startsWith("//") && Buffer.byteLength(path) <= NETWORK_CALIBRATION_LIMITS.pathBytes && !/[\s#\\]|\.\./u.test(path); }
/** The operation a case probes: an HTTP path without its query, a gRPC method path, or `*` for an opaque-TLS stream. */
function operationOf(item, protocol) { return protocol === "tls" ? "*" : protocol === "grpc" ? item.path : pathname(item.path); }
/** A public DNS name with its port: never an address, a single label or a private name. */
function publicAuthority(authority) {
  if (typeof authority !== "string" || !/^[^:]+:([1-9][0-9]{0,4})$/u.test(authority) || Number(authority.split(":")[1]) > 65535) return false;
  const host = authority.slice(0, authority.lastIndexOf(":"));
  return /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/u.test(host) && !/(?:^|\.)(?:localhost|local|internal|invalid|test|localdomain|home|lan|corp)$/u.test(host);
}
function byteObservation(status, mediaType, body) {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body ?? "");
  return { status, mediaType, shapeDigest: assuranceDigest({ body: bytes.length ? "bytes" : "empty", mediaType }), bodyDigest: `sha256:${createHash("sha256").update(bytes).digest("hex")}` };
}
function caseExtra({ sent, declared } = {}) {
  return { ...(sent === undefined ? {} : { sent }), ...(declared === undefined ? {} : { declared: declared === null ? null : { mode: declared.mode, authority: declared.authority } }) };
}
function credentialReference(value) {
  if (!record(value)) throw new Error("Network calibration credential is invalid.");
  exact(value, ["reference", "scope", "header", "scheme"], "network calibration credential");
  if (!secretReference.test(value.reference ?? "")) throw new Error("Network calibration credentials are named only by a SecretStore reference.");
  if (!record(value.scope) || typeof value.scope.namespace !== "string" || Object.entries(value.scope).some(([key, item]) => !scopeKeys.includes(key) || typeof item !== "string" || !item || item.length > 1024)) throw new Error("Network calibration credential scope is invalid.");
  if (!headerPattern.test(value.header ?? "")) throw new Error("Network calibration credential header is not an authentication header.");
  if (value.scheme !== null && !["Bearer", "Basic", "Token"].includes(value.scheme)) throw new Error("Network calibration credential scheme is invalid.");
  return { reference: value.reference, scope: Object.fromEntries(Object.keys(value.scope).sort().map((key) => [key, value.scope[key]])), header: value.header, scheme: value.scheme };
}
function caseResult(value, protocol) {
  if (!record(value)) throw new Error("Network calibration case result is invalid.");
  const optional = ["sent", "declared"].filter((key) => Object.hasOwn(value, key));
  exact(value, ["id", "method", "path", "compare", "real", "standIn", "status", "reason", ...optional], "network calibration case result");
  const item = probeCase({ id: value.id, method: value.method, path: value.path, compare: value.compare }, protocol);
  if (!STATUSES.includes(value.status)) throw new Error("Network calibration case status is invalid.");
  // A write case (HTTP write, gRPC call, opaque-TLS exchange) that was compared says what bytes it sent and how it was declared.
  const sends = isWrite(item), compared = value.status !== "blocked";
  if (Object.hasOwn(value, "sent") ? !sends || !digestPattern.test(value.sent ?? "") : sends && compared) throw new Error("Network calibration case result must say, by digest, what bytes a replay or write case sent.");
  if (Object.hasOwn(value, "declared") ? !isWrite(item) || !(value.declared === null && !compared) && !(record(value.declared) && Object.keys(value.declared).sort().join("\0") === "authority\0mode" && NETWORK_CALIBRATION_WRITE_MODES.includes(value.declared.mode) && publicAuthority(value.declared.authority)) : isWrite(item) && compared)
    throw new Error("Network calibration case result must say how a write case was declared and where it was sent.");
  const extra = caseExtra({ sent: value.sent, declared: Object.hasOwn(value, "declared") ? value.declared : undefined });
  const observation = (side) => {
    if (side === null) return null;
    if (!record(side)) throw new Error("Network calibration case observation is invalid.");
    exact(side, ["status", "mediaType", "shapeDigest", "bodyDigest"], "network calibration case observation");
    const statusValid = protocol === "tls" ? side.status === null && side.mediaType === null : protocol === "grpc" ? bounded(side.status, 0, 16) : bounded(side.status, 100, 599);
    if (!statusValid || !(side.mediaType === null || (typeof side.mediaType === "string" && side.mediaType.length <= 128)) || !digestPattern.test(side.shapeDigest ?? "") || !(side.bodyDigest === null || digestPattern.test(side.bodyDigest)) || (item.compare !== "exact" && side.bodyDigest !== null))
      throw new Error("Network calibration case observation is invalid.");
    return { status: side.status, mediaType: side.mediaType, shapeDigest: side.shapeDigest, bodyDigest: side.bodyDigest };
  };
  const real = observation(value.real), standIn = observation(value.standIn);
  if ((value.status === "blocked") !== (real === null || standIn === null) || (value.status === "matched") !== (value.reason === null)) throw new Error("Network calibration case result is inconsistent.");
  return { ...item, real, standIn, ...extra, status: value.status, reason: value.reason === null ? null : boundedReason(value.reason) };
}
function jsonShape(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return { array: [...new Map(value.map((item) => { const shape = jsonShape(item); return [canonicalAssuranceJson(shape), shape]; })).entries()].sort(([left], [right]) => left < right ? -1 : 1).map(([, shape]) => shape) };
  if (typeof value === "object") return { object: Object.fromEntries(Object.keys(value).sort().map((key) => [key, jsonShape(value[key])])) };
  return typeof value;
}
function pathname(path) { return new URL(path, "http://calibration.invalid").pathname; }
function boundedReason(value) { const text = String(value ?? "blocked").replace(/[\r\n\0]/gu, " ").trim().slice(0, 200); return text || "blocked"; }
function bounded(value, min, max) { return Number.isSafeInteger(value) && value >= min && value <= max; }
function list(value, max, label) { if (!Array.isArray(value) || value.length > max) throw new Error(`Network calibration ${label} must be a list of at most ${max} items.`); return value; }
function record(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
function exact(value, keys, label) { if (Object.keys(value).sort().join("\0") !== [...keys].sort().join("\0")) throw new Error(`The ${label} has missing or unknown fields.`); }
function freeze(value) { if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); } return value; }
