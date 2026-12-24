import { assuranceDigest } from "./assurance-json.mjs";
import { validateServiceRequestAuth } from "./service-request-auth.mjs";
import { createInputBatchContract } from "./input-batch.mjs";

/**
 * A service batch: generated cases that ride on a service world's two booted
 * instances, after the reviewed request sequence.
 *
 * Each case is one bounded HTTP request, identified by the digest of its
 * canonical form. the wrkr sends the cases in order to each instance. Before
 * each case it puts the storage tier back to its seeded state where the
 * engine supports a reset, and moves the wall clock to the last instant the
 * reviewed schedule named. After each case it records what the case alone
 * did: the response (or a crash or timeout), the files and rows it changed,
 * and the outside calls and escapes it made.
 *
 * A batch never changes the reviewed proof: the main request's output,
 * observation and agreement are recorded before the first case is sent. Two
 * instances that disagree on one case do not refuse the world; that case is
 * named with the fields that differed, and only agreeing cases are evidence.
 */
export const SERVICE_BATCH_LIMITS = Object.freeze({ cases: 160, requestBytes: 16 * 1024, batchBytes: 256 * 1024, headers: 16, headerValue: 4096, outcomeBody: 2 * 1024, calls: 64, writes: 64, differences: 16, setup: 8 });
export const SERVICE_BATCH_METHODS = Object.freeze(["GET", "POST", "PUT", "PATCH", "DELETE"]);
/** Response headers a case outcome records, by name. Cookie values are reduced to their names. */
export const SERVICE_BATCH_OUTCOME_HEADERS = Object.freeze(["access-control-allow-origin", "cache-control", "content-type", "location", "set-cookie", "www-authenticate"]);
export const SERVICE_BATCH_OUTCOME_KINDS = Object.freeze(["response", "crash", "timeout", "not-run"]);
const PROTECTED_HEADER = /^(?:authorization|baggage|connection|content-length|cookie|host|traceparent|tracestate|transfer-encoding|x-real-ip)$|^(?:proxy-|sec-|x-forwarded-)/iu;
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const contract = createInputBatchContract({ stem: "Service", validateRequest: validateServiceBatchRequest, validateOutcome: validateServiceBatchOutcome, limits: SERVICE_BATCH_LIMITS });

/** The canonical request of one case: what is sent, and nothing about why. */
export function validateServiceBatchRequest(value) {
  if (!record(value)) throw new Error("A batch case request is an object.");
  const allowed = ["method", "path", "headers", "body", "rawBody", "auth"];
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw new Error("A batch case request has unknown fields.");
  if (!SERVICE_BATCH_METHODS.includes(value.method)) throw new Error("A batch case method must be GET, POST, PUT, PATCH or DELETE.");
  if (typeof value.path !== "string" || !value.path.startsWith("/") || value.path.startsWith("//") || value.path.length > 4096 || /[#\\\r\n\0]/u.test(value.path)
    || new URL(value.path, "http://worlds.invalid").origin !== "http://worlds.invalid") throw new Error("A batch case path must be a bounded local path.");
  if (!record(value.headers) || Object.keys(value.headers).length > SERVICE_BATCH_LIMITS.headers) throw new Error("A batch case needs a bounded header object.");
  for (const [name, item] of Object.entries(value.headers)) {
    if (!/^[a-z0-9-]{1,64}$/u.test(name) || PROTECTED_HEADER.test(name)) throw new Error(`A batch case cannot send the protected or invalid header ${JSON.stringify(name.slice(0, 64))}.`);
    if (typeof item !== "string" || item.length > SERVICE_BATCH_LIMITS.headerValue || /[\r\n\0]/u.test(item)) throw new Error("A batch case header value must be a bounded single-line string.");
  }
  const auth = validateServiceRequestAuth(value.auth);
  if (value.rawBody !== undefined) {
    const raw = value.rawBody;
    if (value.body !== undefined && value.body !== null || value.method === "GET" || !record(raw) || Object.keys(raw).sort().join(",") !== "contentType,dataBase64"
      || typeof raw.contentType !== "string" || !/^[\x20-\x7e]{1,256}$/u.test(raw.contentType) || typeof raw.dataBase64 !== "string"
      || Buffer.from(raw.dataBase64, "base64").toString("base64") !== raw.dataBase64) throw new Error("A batch case raw body must be canonical base64 with a content type.");
  }
  if (value.body !== undefined && value.method === "GET" && value.body !== null) throw new Error("A batch GET case sends no body.");
  const request = { method: value.method, path: value.path, headers: Object.fromEntries(Object.entries(value.headers).sort(([left], [right]) => left < right ? -1 : 1)),
    ...(value.body !== undefined ? { body: structuredClone(value.body) } : {}), ...(value.rawBody !== undefined ? { rawBody: { contentType: value.rawBody.contentType, dataBase64: value.rawBody.dataBase64 } } : {}), ...(auth ? { auth: { ...auth } } : {}) };
  if (Buffer.byteLength(JSON.stringify(request)) > SERVICE_BATCH_LIMITS.requestBytes) throw new Error("A batch case request exceeds its bounded size.");
  return request;
}

/** A case's identity: the digest of its canonical request, and of its setup requests when it has any. */
export function serviceBatchCaseDigest(request, setup) { return contract.caseDigest(request, setup); }

/**
 * Admits a batch: its generator's identity and its cases, each with the
 * digest of its own request, at most SERVICE_BATCH_LIMITS.cases, no case twice.
 */
export function admitServiceBatch(value) { return contract.admit(value); }

/** The cases' digests and the generator, without request bytes: what an intent admits and a receipt pairs. */
export function serviceBatchIntent(batch) { return contract.intent(batch); }

/** Reduces response headers to the recorded names; a cookie keeps only its name. */
export function serviceBatchHeaders(headers) {
  const result = {};
  for (const name of SERVICE_BATCH_OUTCOME_HEADERS) {
    const value = typeof headers?.get === "function" ? (name === "set-cookie" && typeof headers.getSetCookie === "function" ? headers.getSetCookie().join(", ") || null : headers.get(name)) : headers?.[name] ?? null;
    if (value === null || value === undefined) continue;
    result[name] = name === "set-cookie" ? String(value).split(/,(?=\s*[^;,=\s]+=)/u).map((cookie) => cookie.trim().split("=")[0]).filter(Boolean).sort().join(", ") : String(value).slice(0, 1024);
  }
  return result;
}

/** Bounds a response body for the outcome: the parsed body, or its text, cut to the limit with a digest of the whole. */
export function serviceBatchBody(text) {
  const bytes = Buffer.byteLength(text);
  const digest = assuranceDigest({ text });
  if (bytes > SERVICE_BATCH_LIMITS.outcomeBody) return { body: Buffer.from(text).subarray(0, SERVICE_BATCH_LIMITS.outcomeBody).toString("utf8"), bodyDigest: digest, truncated: true };
  if (!text) return { body: null, bodyDigest: digest, truncated: false };
  try { return { body: JSON.parse(text), bodyDigest: digest, truncated: false }; } catch { return { body: text, bodyDigest: digest, truncated: false }; }
}

/** One case's outcome on one instance. */
export function validateServiceBatchOutcome(value) {
  if (!record(value)) throw new Error("A batch case outcome is an object.");
  exact(value, ["kind", "status", "headers", "body", "bodyDigest", "truncated", "writes", "storage", "reset", "calls", "escapes"], "batch case outcome");
  if (!SERVICE_BATCH_OUTCOME_KINDS.includes(value.kind)) throw new Error("A batch case outcome kind is invalid.");
  const response = value.kind === "response";
  if (response ? !Number.isSafeInteger(value.status) || value.status < 100 || value.status > 599 : value.status !== null) throw new Error("Only a response outcome carries a status.");
  if (!record(value.headers) || Object.keys(value.headers).some((name) => !SERVICE_BATCH_OUTCOME_HEADERS.includes(name) || typeof value.headers[name] !== "string")) throw new Error("A batch case outcome records only its named headers.");
  if (response ? value.bodyDigest !== null && !digestPattern.test(value.bodyDigest) : value.body !== null || value.bodyDigest !== null) throw new Error("A batch case outcome body is invalid.");
  if (typeof value.truncated !== "boolean" || Buffer.byteLength(JSON.stringify(value.body)) > SERVICE_BATCH_LIMITS.outcomeBody * 2) throw new Error("A batch case outcome body is unbounded.");
  if (!Array.isArray(value.writes) || value.writes.length > SERVICE_BATCH_LIMITS.writes || value.writes.some((write) => !record(write) || Object.keys(write).sort().join(",") !== "change,digest,path"
    || typeof write.path !== "string" || !["added", "modified", "deleted"].includes(write.change) || (write.digest !== null && !digestPattern.test(write.digest)))) throw new Error("A batch case outcome writes are invalid.");
  if (value.storage !== null && (!Array.isArray(value.storage) || value.storage.some((group) => !record(group) || typeof group.name !== "string" || !Number.isSafeInteger(group.added) || !Number.isSafeInteger(group.removed)
    || !digestPattern.test(group.digest) || !Array.isArray(group.sample) || group.sample.length > 24 || group.sample.some((row) => typeof row !== "string" || row.length > 4096))))
    throw new Error("A batch case outcome storage diff is invalid.");
  if (value.reset !== null && typeof value.reset !== "boolean") throw new Error("A batch case outcome reset is a boolean or null.");
  for (const name of ["calls", "escapes"]) if (!Array.isArray(value[name]) || value[name].length > SERVICE_BATCH_LIMITS.calls || value[name].some((item) => typeof item !== "string" || item.length > 512))
    throw new Error(`A batch case outcome ${name} must be a bounded list of strings.`);
  return value;
}

/** What two instances must agree on for one case. */
export function serviceBatchOutcomeDigest(outcome) { return assuranceDigest(validateServiceBatchOutcome(outcome)); }

/**
 * One case as both instances ran it: agreed when their outcomes are equal,
 * otherwise the differing fields by name. Only an agreeing case is evidence.
 */
export function serviceBatchCaseEvidence(digest, outcomes) { return contract.caseEvidence(digest, outcomes); }

/**
 * Validates batch evidence against the admitted batch: exactly its cases, in
 * order, each with two outcomes and an agreement computed from them.
 */
export function validateServiceBatchEvidence(value, batchInput) { return contract.validateEvidence(value, batchInput); }

/**
 * The identity of the world a batch ran in, the same at every revision: the
 * service node's reviewed input without its revision, its batch, and the
 * inventory digests each revision's own discovery fills in. Base and head
 * pair only when their batches ran in worlds with this same identity.
 */
export function serviceBatchWorldDigest(input) {
  if (!record(input)) throw new Error("A batch world is a service node input.");
  const { revision: _revision, batch: _batch, ...world } = input;
  // Only source-discovered binding fields are revision-neutral. User request
  // bodies, seed rows, stand-in responses and argv may themselves legitimately
  // contain keys named inventory or inventoryDigest; those remain semantic.
  const binding = (value) => {
    if (!record(value)) return value;
    const {inventory: _inventory, inventoryDigest: _digest, ...rest} = value;
    if (record(rest.plan)) {
      const {inventoryDigest: _planDigest, ...plan} = rest.plan;
      // A candidate id is the digest of its boundary coordinate AND anchors, so it moves with the source; the world
      // identity must not. Replace each cut's candidate id with its position in the (comparison-stable) cut order, and
      // re-key any per-cut datasets the same way, so base and head: the same boundaries with different ids, share one
      // world identity. Cut order is preserved across a source comparison (comparisonWorldPlan maps cuts in place).
      if (Array.isArray(plan.cuts)) {
        const ordinal = new Map(plan.cuts.map((cut, index) => [record(cut) ? cut.candidateId : undefined, String(index)]));
        plan.cuts = plan.cuts.map((cut, index) => record(cut) ? {...cut, candidateId: String(index)} : cut);
        if (record(rest.datasets)) {
          const datasets = {};
          for (const [id, data] of Object.entries(rest.datasets)) datasets[ordinal.get(id) ?? id] = data;
          rest.datasets = datasets;
        }
      }
      rest.plan = plan;
    }
    return rest;
  };
  for (const key of ['networkWorld', 'storageWorld', 'processWorld', 'moduleTier']) if (world[key] !== undefined) world[key] = binding(world[key]);
  return assuranceDigest({ kind: "WorldsServiceBatchWorld", version: 1, world });
}

/**
 * Pairs a head batch receipt with the base batch receipts that cover its
 * cases: every base side ran at one revision, in a world with the head's
 * world identity (serviceBatchWorldDigest), and together they ran every head
 * case (a cached case may come from an earlier base proof). Returns, in the
 * head's order, the cases both sides' instances agreed on, side by side, and
 * names the cases either side dropped.
 */
export function pairServiceBatchReceipts(bases, head) { return contract.pair(bases, head); }

function record(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
function exact(value, keys, label) {
  if (Object.keys(value).sort().join("\0") !== [...keys].sort().join("\0")) throw new Error(`The ${label} has missing or unknown fields.`);
}
