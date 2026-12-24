import test from "node:test";
import assert from "node:assert/strict";
import {
  admitServiceBatch, pairServiceBatchReceipts, serviceBatchBody, serviceBatchCaseDigest, serviceBatchCaseEvidence, serviceBatchHeaders, serviceBatchIntent,
  serviceBatchWorldDigest, validateServiceBatchEvidence, validateServiceBatchRequest, SERVICE_BATCH_LIMITS,
} from "../src/service-batch.mjs";

const request = (path, extra = {}) => ({ method: "POST", path, headers: { "content-type": "application/json" }, body: { name: path }, ...extra });
const batchOf = (...requests) => ({ kind: "WorldsServiceBatch", version: 1, generator: { id: "thewrkr.generation", version: 1 }, cases: requests.map((item) => ({ digest: serviceBatchCaseDigest(item), request: item })) });
const outcome = (status, extra = {}) => ({ kind: "response", status, headers: {}, body: { ok: status < 400 }, bodyDigest: `sha256:${"a".repeat(64)}`, truncated: false, writes: [], storage: null, reset: null, calls: [], escapes: [], ...extra });

test("a case is identified by its canonical request, whatever order its headers arrive in", () => {
  const left = serviceBatchCaseDigest({ method: "GET", path: "/a", headers: { "x-b": "1", "x-a": "2" } });
  const right = serviceBatchCaseDigest({ method: "GET", path: "/a", headers: { "x-a": "2", "x-b": "1" } });
  assert.equal(left, right);
  assert.notEqual(left, serviceBatchCaseDigest({ method: "GET", path: "/b", headers: {} }));
});

test("a case cannot send protected headers, a raw authorization or a remote path", () => {
  for (const name of ["authorization", "cookie", "host", "traceparent", "x-forwarded-for", "sec-fetch-mode", "proxy-authorization", "content-length"])
    assert.throws(() => validateServiceBatchRequest({ method: "GET", path: "/", headers: { [name]: "x" } }), /protected or invalid header/u);
  assert.throws(() => validateServiceBatchRequest({ method: "GET", path: "//evil.example/", headers: {} }), /bounded local path/u);
  assert.throws(() => validateServiceBatchRequest({ method: "TRACE", path: "/", headers: {} }), /method/u);
  assert.throws(() => validateServiceBatchRequest({ method: "GET", path: "/", headers: {}, body: { a: 1 } }), /GET case sends no body/u);
  assert.deepEqual(validateServiceBatchRequest({ method: "GET", path: "/", headers: {}, auth: { scheme: "basic", username: "a:b", password: "c" } }).auth, { scheme: "basic", username: "a:b", password: "c" });
});

test("a batch admits each case under its own digest, once, within its bounds", () => {
  const batch = admitServiceBatch(batchOf(request("/a"), request("/b")));
  assert.equal(batch.cases.length, 2);
  assert.match(batch.digest, /^sha256:[a-f0-9]{64}$/u);
  const forged = batchOf(request("/a"));
  forged.cases[0].request = request("/c");
  assert.throws(() => admitServiceBatch(forged), /digest of its request/u);
  assert.throws(() => admitServiceBatch(batchOf(request("/a"), request("/a"))), /repeats an earlier case/u);
  assert.throws(() => admitServiceBatch(batchOf(...Array.from({ length: SERVICE_BATCH_LIMITS.cases + 1 }, (_, index) => request(`/${index}`)))), /one to 160 cases/u);
  const intent = serviceBatchIntent(batchOf(request("/a")));
  assert.deepEqual(Object.keys(intent).sort(), ["batchDigest", "cases", "generator", "kind", "version"]);
  assert.equal(JSON.stringify(intent).includes("/a"), false, "the intent carries digests, not requests");
});

test("an outcome keeps only the named response headers, and a cookie only its name", () => {
  const headers = new Headers([["content-type", "application/json"], ["x-secret", "1"], ["set-cookie", "session=abc; Path=/"], ["set-cookie", "theme=dark"]]);
  assert.deepEqual(serviceBatchHeaders(headers), { "content-type": "application/json", "set-cookie": "session, theme" });
  const long = serviceBatchBody("x".repeat(SERVICE_BATCH_LIMITS.outcomeBody + 10));
  assert.equal(long.truncated, true);
  assert.deepEqual(serviceBatchBody("{\"a\":1}").body, { a: 1 });
});

test("two instances that disagree on one case drop that case and name the fields, never the world", () => {
  const agreed = serviceBatchCaseEvidence("sha256:" + "1".repeat(64), [outcome(200), outcome(200)]);
  assert.equal(agreed.agreed, true);
  const differed = serviceBatchCaseEvidence("sha256:" + "2".repeat(64), [outcome(200, { body: { id: 1 } }), outcome(200, { body: { id: 2 } })]);
  assert.equal(differed.agreed, false);
  assert.equal(differed.outcome, null);
  assert.deepEqual(differed.differences, ["body.id"]);
});

test("batch evidence holds exactly the admitted cases with honest agreement", () => {
  const input = batchOf(request("/a"), request("/b"));
  const batch = admitServiceBatch(input);
  const evidence = { kind: "WorldsServiceBatchEvidence", version: 1, batchDigest: batch.digest, generator: batch.generator, storageReset: "none",
    cases: [serviceBatchCaseEvidence(batch.cases[0].digest, [outcome(200), outcome(200)]), serviceBatchCaseEvidence(batch.cases[1].digest, [outcome(500), outcome(500)])] };
  const verified = validateServiceBatchEvidence(evidence, input);
  assert.equal(verified.cases[1].outcome.status, 500);
  assert.deepEqual(validateServiceBatchEvidence(verified, input), verified);
  assert.throws(() => validateServiceBatchEvidence({ ...verified, digest: `sha256:${"f".repeat(64)}` }, input), /digest mismatch/);
  const lying = structuredClone(evidence);
  lying.cases[1].outcomes[1].status = 200;
  assert.throws(() => validateServiceBatchEvidence(lying, input), /misstates its agreement/u);
  assert.throws(() => validateServiceBatchEvidence({ ...evidence, cases: evidence.cases.slice(0, 1) }, input), /exactly its cases/u);
});

test("base and head pair only when they ran the same batch in the same world at two revisions", () => {
  const input = batchOf(request("/a"), request("/b"));
  const batch = admitServiceBatch(input);
  const side = (outcomes) => validateServiceBatchEvidence({ kind: "WorldsServiceBatchEvidence", version: 1, batchDigest: batch.digest, generator: batch.generator, storageReset: "none",
    cases: batch.cases.map((item, index) => serviceBatchCaseEvidence(item.digest, outcomes[index])) }, input);
  const base = { revision: "a".repeat(40), worldDigest: `sha256:${"c".repeat(64)}`, batch: side([[outcome(401), outcome(401)], [outcome(200), outcome(200, { body: { n: 2 } })]]) };
  const head = { revision: "b".repeat(40), worldDigest: base.worldDigest, batch: side([[outcome(200), outcome(200)], [outcome(200), outcome(200)]]) };
  const pair = pairServiceBatchReceipts(base, head);
  assert.equal(pair.pairs.length, 1);
  assert.equal(pair.pairs[0].base.status, 401);
  assert.equal(pair.pairs[0].head.status, 200);
  assert.deepEqual(pair.dropped.map((item) => item.side), ["base"]);
  assert.throws(() => pairServiceBatchReceipts(base, { ...head, worldDigest: `sha256:${"d".repeat(64)}` }), /different worlds/u);
  assert.throws(() => pairServiceBatchReceipts(base, { ...head, revision: base.revision }), /two revisions/u);
});

test("a batch's world is the same at every revision, and differs when the reviewed world does", () => {
  const input = (revision, env) => ({ revision, sourcePath: "server.js", method: "GET", path: "/", headers: {}, processWorld: { plan: { inventoryDigest: `sha256:${revision[0].repeat(64)}`, inputs: { env } }, requestClock: [null] }, batch: { cases: [revision] } });
  assert.equal(serviceBatchWorldDigest(input("a".repeat(40), { A: "1" })), serviceBatchWorldDigest(input("b".repeat(40), { A: "1" })));
  assert.notEqual(serviceBatchWorldDigest(input("a".repeat(40), { A: "1" })), serviceBatchWorldDigest(input("a".repeat(40), { A: "2" })));
});

test("a head batch pairs with several base batches at one revision that together ran its cases", () => {
  const all = batchOf(request("/a"), request("/b"));
  const onlyA = batchOf(request("/a")), onlyB = batchOf(request("/b"));
  const evidence = (input, statuses) => { const batch = admitServiceBatch(input); return validateServiceBatchEvidence({ kind: "WorldsServiceBatchEvidence", version: 1, batchDigest: batch.digest, generator: batch.generator, storageReset: "none",
    cases: batch.cases.map((item, index) => serviceBatchCaseEvidence(item.digest, [outcome(statuses[index]), outcome(statuses[index])])) }, input); };
  const world = `sha256:${"c".repeat(64)}`;
  const head = { revision: "b".repeat(40), worldDigest: world, batch: evidence(all, [200, 500]) };
  const pair = pairServiceBatchReceipts([{ revision: "a".repeat(40), worldDigest: world, batch: evidence(onlyA, [401]) }, { revision: "a".repeat(40), worldDigest: world, batch: evidence(onlyB, [200]) }], head);
  assert.deepEqual(pair.pairs.map(item => [item.base.status, item.head.status]), [[401, 200], [200, 500]]);
  assert.throws(() => pairServiceBatchReceipts([{ revision: "a".repeat(40), worldDigest: world, batch: evidence(onlyA, [401]) }], head), /did not run every head case/);
  assert.throws(() => pairServiceBatchReceipts([{ revision: "a".repeat(40), worldDigest: world, batch: evidence(onlyA, [401]) }, { revision: "c".repeat(40), worldDigest: world, batch: evidence(onlyB, [200]) }], head), /different revisions/);
});


test('world identity retains inventory-named request data and controlled input values', () => {
  const input = {revision: 'a'.repeat(40), sourcePath: 'server.js', method: 'POST', path: '/', headers: {}, body: {inventory: 1, inventoryDigest: 'before'}, processWorld: {plan: {inventoryDigest: 'binding', inputs: {env: {inventory: 'before'}}}}};
  for (const other of [
    {...input, body: {...input.body, inventory: 2}},
    {...input, body: {...input.body, inventoryDigest: 'after'}},
    {...input, processWorld: {plan: {inventoryDigest: 'binding', inputs: {env: {inventory: 'after'}}}}},
  ]) assert.notEqual(serviceBatchWorldDigest(input), serviceBatchWorldDigest(other));
});
