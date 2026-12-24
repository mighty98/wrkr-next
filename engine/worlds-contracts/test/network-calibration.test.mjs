import test from "node:test";
import assert from "node:assert/strict";
import {
  admitNetworkCalibrationRequest, calibrationObservation, compareCalibrationCase, blockedCalibrationCase,
  sealNetworkCalibrationReceipt, validateNetworkCalibrationReceipt, calibrationBindsCut, calibrationCoversCut,
  grpcCalibrationObservation, streamCalibrationObservation, admitCalibrationWriteDeclaration, calibrationWriteTargets,
} from "../src/network-calibration.mjs";
import { assuranceDigest } from "../src/assurance-json.mjs";

const ARTIFACT = `sha256:${"a".repeat(64)}`;
const REFERENCE = "pwsecret:v1:0f8fad5b-d9cb-469f-a165-70867728950e";
const request = (patch = {}) => ({
  kind: "WorldsNetworkCalibrationRequest", version: 1,
  subject: { protocol: "https", authority: "api.rates.example.com:443", model: "emulator", reference: ARTIFACT },
  cases: [{ id: "quote", method: "GET", path: "/v1/rates?base=EUR", compare: "shape" }, { id: "quote-exact", method: "HEAD", path: "/v1/rates", compare: "status" }],
  credential: { reference: REFERENCE, scope: { namespace: "calibration", tenant: "acme" }, header: "authorization", scheme: "Bearer" },
  maxAgeHours: 24, budget: { requests: 4, responseBytes: 65536, timeoutMs: 5000 }, ...patch,
});
const json = (status, value) => calibrationObservation({ status, headers: { "content-type": "application/json; charset=utf-8" }, body: Buffer.from(JSON.stringify(value)) });

test("a calibration request is bounded, read-only and names credentials only by SecretStore reference", () => {
  const admitted = admitNetworkCalibrationRequest(request());
  assert.match(admitted.digest, /^sha256:[a-f0-9]{64}$/u);
  assert.deepEqual(admitted.credential.scope, { namespace: "calibration", tenant: "acme" });
  // A write is probed only under a declaration the request carries.
  for (const method of ["POST", "PUT", "PATCH", "DELETE"])
    assert.throws(() => admitNetworkCalibrationRequest(request({ cases: [{ id: "write", method, path: "/v1/rates", compare: "status" }] })), /write-undeclared/);
  assert.throws(() => admitNetworkCalibrationRequest(request({ cases: [{ id: "trace", method: "TRACE", path: "/v1/rates", compare: "status" }] })), /method is invalid/);
  assert.throws(() => admitNetworkCalibrationRequest(request({ credential: { reference: "sk_live_123", scope: { namespace: "c" }, header: "authorization", scheme: "Bearer" } })), /SecretStore reference/);
  assert.throws(() => admitNetworkCalibrationRequest(request({ credential: { reference: REFERENCE, scope: { namespace: "c" }, header: "authorization", scheme: "Bearer", token: "x" } })), /missing or unknown fields/);
  assert.throws(() => admitNetworkCalibrationRequest(request({ credential: { reference: REFERENCE, scope: { namespace: "c" }, header: "cookie", scheme: null } })), /not an authentication header/);
  assert.throws(() => admitNetworkCalibrationRequest(request({ budget: { requests: 1, responseBytes: 1, timeoutMs: 5000 } })), /one real request per case/);
  assert.throws(() => admitNetworkCalibrationRequest(request({ budget: { requests: 65, responseBytes: 1, timeoutMs: 5000 } })), /exceeds its limits/);
  assert.throws(() => admitNetworkCalibrationRequest(request({ subject: { protocol: "tcp", authority: "ledger.example.com:443", model: "replay", reference: ARTIFACT } })), /HTTP, HTTPS, gRPC and TLS cuts only/);
  assert.throws(() => admitNetworkCalibrationRequest(request({ cases: [{ id: "up", method: "GET", path: "/../admin", compare: "shape" }] })), /path is invalid/);
  assert.throws(() => admitNetworkCalibrationRequest(request({ cases: [] })), /at least one case/);
  assert.equal(admitNetworkCalibrationRequest(request({ credential: null })).credential, null);
  for (const authority of ["169.254.169.254:80", "127.0.0.1:443", "localhost:443", "metadata.google.internal:80", "printer.local:443"])
    assert.throws(() => admitNetworkCalibrationRequest(request({ subject: { protocol: "https", authority, model: "emulator", reference: ARTIFACT } })), /public DNS name|authority/, authority);
});

test("cases compare status, JSON shape or exact bytes, and a stand-in must answer alike twice", () => {
  const [shape, status] = request().cases;
  assert.equal(compareCalibrationCase(shape, json(200, { base: "EUR", rate: 1.1 }), json(200, { base: "GBP", rate: 2 }), json(200, { base: "USD", rate: 3 })).status, "matched");
  assert.deepEqual(compareCalibrationCase(shape, json(200, { base: "EUR", rate: 1.1 }), json(200, { base: "EUR", rate: "1.1" }), json(200, { base: "EUR", rate: "1.1" })).reason, "stand-in-differs");
  assert.equal(compareCalibrationCase(shape, json(200, { a: 1 }), json(200, { a: 1 }), json(200, { a: "x" })).reason, "stand-in-nondeterministic");
  assert.equal(compareCalibrationCase(status, json(404, {}), json(404, { other: true }), json(404, [])).status, "matched");
  const exact = { id: "exact", method: "GET", path: "/v1/rates", compare: "exact" };
  assert.equal(compareCalibrationCase(exact, json(200, { a: 1 }), json(200, { a: 2 }), json(200, { a: 2 })).status, "diverged");
  // Only an exact comparison keeps a body digest; the others keep the shape alone.
  assert.equal(compareCalibrationCase(shape, json(200, { a: 1 }), json(200, { a: 1 }), json(200, { a: 1 })).real.bodyDigest, null);
  assert.match(compareCalibrationCase(exact, json(200, { a: 1 }), json(200, { a: 1 }), json(200, { a: 1 })).real.bodyDigest, /^sha256:/u);
});

test("a sealed receipt is calibrated only when every case matched, and binds exactly its stand-in and operations", () => {
  const admitted = admitNetworkCalibrationRequest(request());
  const matched = admitted.cases.map((item) => compareCalibrationCase(item, json(200, { rate: 1 }), json(200, { rate: 2 }), json(200, { rate: 3 })));
  const receipt = sealNetworkCalibrationReceipt({ request: request(), artifactDigest: ARTIFACT, cases: matched, calibratedAt: "2026-10-01T00:00:00Z", used: { requests: 2, responseBytes: 20 } });
  assert.equal(receipt.status, "calibrated");
  assert.deepEqual(receipt.operations, ["/v1/rates"]);
  assert.equal(receipt.validUntil, "2026-10-02T00:00:00.000Z");
  assert.deepEqual(receipt.credential, { referenceDigest: assuranceDigest(REFERENCE), header: "authorization" });
  assert.doesNotMatch(JSON.stringify(receipt), new RegExp(REFERENCE));
  assert.equal(validateNetworkCalibrationReceipt(structuredClone(receipt)).digest, receipt.digest);
  assert.throws(() => validateNetworkCalibrationReceipt({ ...structuredClone(receipt), status: "diverged" }), /does not follow/);
  assert.throws(() => validateNetworkCalibrationReceipt({ ...structuredClone(receipt), validUntil: "2027-10-01T00:00:00.000Z" }), /validity/);
  const route = { authority: "api.rates.example.com:443", protocol: "https", model: "emulator", artifactDigest: ARTIFACT, operations: ["/v1/rates"] };
  assert.equal(calibrationBindsCut(receipt, route), true);
  assert.equal(calibrationCoversCut(receipt, route, "2026-10-01T12:00:00Z"), true);
  assert.equal(calibrationCoversCut(receipt, route, "2026-10-02T00:00:01Z"), false);
  for (const patch of [{ artifactDigest: `sha256:${"b".repeat(64)}` }, { model: "state-machine" }, { authority: "api.other.example.com:443" }, { operations: ["/v1/rates", "/v1/admin"] }, { operations: ["/*"] }])
    assert.equal(calibrationBindsCut(receipt, { ...route, ...patch }), false, JSON.stringify(patch));
  const diverged = sealNetworkCalibrationReceipt({ request: request(), artifactDigest: ARTIFACT, cases: [matched[0], compareCalibrationCase(admitted.cases[1], json(200, {}), json(500, {}), json(500, {}))], calibratedAt: "2026-10-01T00:00:00Z", used: { requests: 2, responseBytes: 4 } });
  assert.equal(diverged.status, "diverged"); assert.equal(calibrationBindsCut(diverged, route), false);
  const blocked = sealNetworkCalibrationReceipt({ request: request(), artifactDigest: ARTIFACT, cases: [matched[0], blockedCalibrationCase(admitted.cases[1], "real provider timed out")], calibratedAt: "2026-10-01T00:00:00Z", used: { requests: 1, responseBytes: 2 } });
  assert.equal(blocked.status, "blocked");
});

const LEDGER = "/ledger.v1.Ledger/Post";
const dryRun = (...operations) => ({ mode: "dry-run", authority: null, marker: null, operations });
const grpcRequest = (patch = {}) => request({ subject: { protocol: "grpc", authority: "ledger.example.com:443", model: "replay", reference: ARTIFACT }, cases: [{ id: "post", method: "POST", path: LEDGER, compare: "exact" }], writes: dryRun(`POST ${LEDGER}`), ...patch });
const tlsRequest = (patch = {}) => request({ subject: { protocol: "tls", authority: "queue.example.com:443", model: "replay", reference: ARTIFACT }, cases: [{ id: "publish", method: "STREAM", path: "*", compare: "exact" }], credential: null, writes: { mode: "sandbox", authority: "sandbox.queue.example.com:443", marker: null, operations: ["STREAM *"] }, ...patch });
const frame = (text) => { const payload = Buffer.from(text); return Buffer.concat([Buffer.from([0, 0, 0, 0, payload.length]), payload]); };
const grpc = (status, text) => grpcCalibrationObservation({ grpcStatus: status, headers: { "content-type": "application/grpc" }, body: frame(text) });
const SENT = `sha256:${"c".repeat(64)}`;

test("gRPC and opaque-TLS replays are calibrated by unary calls and recorded byte exchanges", () => {
  assert.equal(admitNetworkCalibrationRequest(grpcRequest()).subject.protocol, "grpc");
  assert.equal(admitNetworkCalibrationRequest(grpcRequest({ cases: [{ id: "post", method: "POST", path: LEDGER, compare: "status" }] })).cases[0].compare, "status");
  // No gRPC stand-in carries a message descriptor, so a decoded shape cannot be compared.
  assert.throws(() => admitNetworkCalibrationRequest(grpcRequest({ cases: [{ id: "post", method: "POST", path: LEDGER, compare: "shape" }] })), /descriptor/);
  assert.throws(() => admitNetworkCalibrationRequest(grpcRequest({ cases: [{ id: "post", method: "GET", path: LEDGER, compare: "exact" }] })), /gRPC calibration case/);
  assert.throws(() => admitNetworkCalibrationRequest(grpcRequest({ cases: [{ id: "post", method: "POST", path: "/v1/rates/eur", compare: "exact" }] })), /gRPC calibration case/);
  assert.throws(() => admitNetworkCalibrationRequest(grpcRequest({ subject: { protocol: "grpc", authority: "ledger.example.com:443", model: "emulator", reference: ARTIFACT } })), /recorded replays/);
  assert.equal(admitNetworkCalibrationRequest(tlsRequest()).cases[0].path, "*");
  assert.throws(() => admitNetworkCalibrationRequest(tlsRequest({ cases: [{ id: "publish", method: "STREAM", path: "*", compare: "status" }] })), /exact server bytes/);
  assert.throws(() => admitNetworkCalibrationRequest(tlsRequest({ credential: request().credential })), /carries no credential/);
  // A recorded call or byte exchange may change the provider, so it is a write: refused unless declared.
  const { writes: _grpcWrites, ...undeclaredGrpc } = grpcRequest(), { writes: _tlsWrites, ...undeclaredTls } = tlsRequest();
  assert.throws(() => admitNetworkCalibrationRequest(undeclaredGrpc), (error) => error.code === "NETWORK_CALIBRATION_WRITE_UNDECLARED" && /write-undeclared/.test(error.message));
  assert.throws(() => admitNetworkCalibrationRequest(undeclaredTls), /write-undeclared/);
  assert.throws(() => admitNetworkCalibrationRequest(grpcRequest({ writes: dryRun("POST /ledger.v1.Ledger/Void") })), /write-undeclared/);
  assert.throws(() => admitNetworkCalibrationRequest(tlsRequest({ writes: { mode: "test-mode", authority: null, marker: { header: "x-test", value: "1" }, operations: ["STREAM *"] } })), /no test-mode marker/);
  // gRPC compares grpc-status, and the message bytes when exact.
  const [post] = admitNetworkCalibrationRequest(grpcRequest()).cases;
  const ledger = { sent: SENT, declared: { mode: "dry-run", authority: "ledger.example.com:443" } };
  assert.equal(compareCalibrationCase(post, grpc(0, "posted=1"), grpc(0, "posted=1"), grpc(0, "posted=1"), ledger).status, "matched");
  assert.equal(compareCalibrationCase(post, grpc(0, "posted=1"), grpc(0, "posted=2"), grpc(0, "posted=2"), ledger).reason, "stand-in-differs");
  assert.equal(compareCalibrationCase({ ...post, compare: "status" }, grpc(0, "posted=1"), grpc(0, "posted=2"), grpc(0, "posted=2"), ledger).status, "matched");
  assert.equal(compareCalibrationCase({ ...post, compare: "status" }, grpc(7, ""), grpc(0, "posted=1"), grpc(0, "posted=1"), ledger).reason, "stand-in-differs");
  assert.throws(() => grpcCalibrationObservation({ grpcStatus: 17, headers: {}, body: Buffer.alloc(0) }), /grpc-status/);
  const matched = compareCalibrationCase(post, grpc(0, "posted=1"), grpc(0, "posted=1"), grpc(0, "posted=1"), ledger);
  const receipt = sealNetworkCalibrationReceipt({ request: grpcRequest(), artifactDigest: ARTIFACT, cases: [matched], calibratedAt: "2026-10-01T00:00:00Z", used: { requests: 1, responseBytes: 13 } });
  assert.deepEqual([receipt.status, receipt.operations, receipt.cases[0].sent, receipt.cases[0].real.status], ["calibrated", [LEDGER], SENT, 0]);
  const route = { authority: "ledger.example.com:443", protocol: "grpc", model: "replay", artifactDigest: ARTIFACT, operations: [LEDGER] };
  assert.equal(calibrationBindsCut(structuredClone(receipt), route), true);
  assert.equal(calibrationBindsCut(receipt, { ...route, operations: [LEDGER, "/ledger.v1.Ledger/Void"] }), false);
  assert.equal(calibrationBindsCut(receipt, { ...route, protocol: "https" }), false);
  // A replay case must say what bytes it sent.
  assert.throws(() => sealNetworkCalibrationReceipt({ request: grpcRequest(), artifactDigest: ARTIFACT, cases: [{ ...matched, sent: undefined }], calibratedAt: "2026-10-01T00:00:00Z", used: { requests: 1, responseBytes: 13 } }), /sent/);
  // Opaque TLS compares the exact server bytes.
  const [publish] = admitNetworkCalibrationRequest(tlsRequest()).cases;
  const bytes = (text) => streamCalibrationObservation({ body: Buffer.from(text) });
  const sandboxed = { sent: SENT, declared: { mode: "sandbox", authority: "sandbox.queue.example.com:443" } };
  assert.equal(compareCalibrationCase(publish, bytes("ACK 1\n"), bytes("ACK 2\n"), bytes("ACK 2\n"), sandboxed).reason, "stand-in-differs");
  const queue = sealNetworkCalibrationReceipt({ request: tlsRequest(), artifactDigest: ARTIFACT, cases: [compareCalibrationCase(publish, bytes("ACK 1\n"), bytes("ACK 1\n"), bytes("ACK 1\n"), sandboxed)], calibratedAt: "2026-10-01T00:00:00Z", used: { requests: 1, responseBytes: 6 } });
  assert.deepEqual([queue.status, queue.operations, queue.credential, queue.cases[0].real.status], ["calibrated", ["*"], null, null]);
  assert.equal(calibrationBindsCut(validateNetworkCalibrationReceipt(structuredClone(queue)), { authority: "queue.example.com:443", protocol: "tls", model: "replay", artifactDigest: ARTIFACT, operations: ["*"] }), true);
});

const writes = { mode: "sandbox", authority: "sandbox.pay.example.com:443", marker: null, operations: ["POST /v1/charges"] };
const PAY = { protocol: "https", authority: "api.pay.example.com:443", model: "state-machine", reference: ARTIFACT };
const payRequest = (patch = {}) => request({ subject: PAY,
  cases: [{ id: "charge", method: "POST", path: "/v1/charges", compare: "shape", body: { amount: 5 } }, { id: "list", method: "GET", path: "/v1/charges", compare: "status" }], writes, ...patch });

test("a write is probed only under a declared sandbox, test mode or dry run that the request carries", () => {
  for (const bad of [{ ...writes, authority: null }, { ...writes, authority: "127.0.0.1:443" }, { ...writes, authority: PAY.authority }, { ...writes, operations: ["GET /v1/charges"] }, { ...writes, operations: [] },
    { mode: "test-mode", authority: null, marker: null, operations: writes.operations }, { mode: "test-mode", authority: null, marker: { header: "authorization", value: "x" }, operations: writes.operations },
    { mode: "dry-run", authority: "sandbox.pay.example.com:443", marker: null, operations: writes.operations }, { ...writes, mode: "production" }, { ...writes, extra: true }])
    assert.throws(() => admitCalibrationWriteDeclaration(bad, PAY), /write declaration/, JSON.stringify(bad));
  assert.deepEqual(admitCalibrationWriteDeclaration({ mode: "test-mode", authority: null, marker: { header: "x-test-mode", value: "true" }, operations: ["POST /v1/charges", "DELETE /v1/charges"] }, PAY).operations, ["DELETE /v1/charges", "POST /v1/charges"]);
  const admitted = admitNetworkCalibrationRequest(payRequest());
  assert.deepEqual([admitted.cases[0].body, admitted.writes.mode], [{ amount: 5 }, "sandbox"]);
  const targets = calibrationWriteTargets(payRequest());
  assert.deepEqual(targets.get("charge"), { mode: "sandbox", authority: "sandbox.pay.example.com:443", marker: null });
  assert.equal(targets.has("list"), false);
  assert.equal(calibrationWriteTargets({ ...payRequest(), writes: { mode: "dry-run", authority: null, marker: null, operations: ["POST /v1/charges"] } }).get("charge").authority, PAY.authority);
  // A write the declaration does not list, or no declaration at all, is refused before anything is sent.
  assert.throws(() => admitNetworkCalibrationRequest(payRequest({ cases: [{ id: "refund", method: "POST", path: "/v1/refunds", compare: "status" }] })), /write-undeclared \(the sandbox declaration does not list it\)/);
  const { writes: _writes, ...undeclared } = payRequest();
  assert.throws(() => admitNetworkCalibrationRequest(undeclared), /write-undeclared/);
  assert.throws(() => admitNetworkCalibrationRequest(payRequest({ cases: [{ id: "list", method: "GET", path: "/v1/charges", compare: "status", body: {} }] })), /body/);
  assert.throws(() => admitNetworkCalibrationRequest(request({ writes })), /no write case/);
  assert.throws(() => admitNetworkCalibrationRequest(payRequest({ cases: [{ id: "charge", method: "POST", path: "/v1/charges", compare: "shape", body: { blob: "x".repeat(70_000) } }] })), /body exceeds/);
  // A matched write case keeps where it was sent and how it was declared; it binds the cut for that write.
  const charge = compareCalibrationCase(admitted.cases[0], json(201, { id: "ch_9" }), json(201, { id: "ch_1" }), json(201, { id: "ch_1" }), { sent: SENT, declared: { mode: "sandbox", authority: "sandbox.pay.example.com:443" } });
  const list = compareCalibrationCase(admitted.cases[1], json(200, []), json(200, []), json(200, []));
  const receipt = sealNetworkCalibrationReceipt({ request: payRequest(), artifactDigest: ARTIFACT, cases: [charge, list], calibratedAt: "2026-10-01T00:00:00Z", used: { requests: 2, responseBytes: 20 } });
  assert.deepEqual(validateNetworkCalibrationReceipt(structuredClone(receipt)).cases[0].declared, { mode: "sandbox", authority: "sandbox.pay.example.com:443" });
  assert.doesNotMatch(JSON.stringify(receipt), /amount/);
  assert.equal(calibrationBindsCut(receipt, { authority: PAY.authority, protocol: "https", model: "state-machine", artifactDigest: ARTIFACT, operations: ["POST /v1/charges"] }), true);
  assert.throws(() => sealNetworkCalibrationReceipt({ request: payRequest(), artifactDigest: ARTIFACT, cases: [{ ...charge, declared: undefined }, list], calibratedAt: "2026-10-01T00:00:00Z", used: { requests: 2, responseBytes: 20 } }), /declared/);
  assert.throws(() => sealNetworkCalibrationReceipt({ request: payRequest(), artifactDigest: ARTIFACT, cases: [charge, { ...list, sent: SENT }], calibratedAt: "2026-10-01T00:00:00Z", used: { requests: 2, responseBytes: 20 } }), /sent/);
  // A blocked write sent nothing it needs to account for.
  const blocked = sealNetworkCalibrationReceipt({ request: payRequest(), artifactDigest: ARTIFACT, cases: [blockedCalibrationCase(admitted.cases[0], "budget-exhausted"), list], calibratedAt: "2026-10-01T00:00:00Z", used: { requests: 1, responseBytes: 2 } });
  assert.equal(blocked.status, "blocked");
});
