import test, { after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHmac, randomBytes } from "node:crypto";
import {
  compileCallbackContract,
  CallbackDispatcher,
  callbackSignature,
} from "../src/core/callbacks.mjs";
const ref = "pwsecret:v1:00000000-0000-0000-0000-000000000001";
const usernameRef = "pwsecret:v1:00000000-0000-0000-0000-000000000002";
const passwordRef = "pwsecret:v1:00000000-0000-0000-0000-000000000003";
function contract(destination, extra = {}) {
  return compileCallbackContract(
    {
      apiVersion: "worlds.dev/v1alpha1",
      kind: "CallbackContract",
      metadata: { name: "callback-fixture" },
      destination,
      signing: { scheme: "standardwebhooks-v1", secretRef: ref },
      retry: { maxAttempts: 5, delaysMs: [0] },
      ...extra,
    },
    { allowedOrigins: [new URL(destination).origin] },
  );
}
const directories = [];
after(() => {
  for (const d of directories) fs.rmSync(d, { recursive: true, force: true });
});
function temp(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "pw-callback-"));
  directories.push(d);
  return d;
}
test("Basic callback authentication composes with signing, survives restart, and stays out of persistent receipts", async (t) => {
  const username = "owned-" + randomBytes(12).toString("hex"), password = randomBytes(24).toString("hex");
  const secret = "whsec_" + randomBytes(32).toString("base64");
  const authorization = "Basic " + Buffer.from(`${username}:${password}`).toString("base64");
  const receiver = http.createServer(async (req, res) => {
    let raw = ""; for await (const bytes of req) raw += bytes;
    const signed = callbackSignature({ scheme: "standardwebhooks-v1", secret, eventId: req.headers["webhook-id"], timestamp: Number(req.headers["webhook-timestamp"]), body: raw });
    res.statusCode = req.headers.authorization !== authorization ? 401 : req.headers["webhook-signature"] !== signed ? 400 : 200;
    res.end("ok");
  });
  await new Promise(resolve => receiver.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => receiver.close(resolve)));
  const plan = contract(`http://127.0.0.1:${receiver.address().port}/callback`, { auth: { scheme: "basic", usernameRef, passwordRef } });
  const values = new Map([[ref, secret], [usernameRef, username], [passwordRef, password]]);
  const options = { directory: temp(t), worldId: "w-basic", contract: plan, resolveSecret: ref => { assert(values.has(ref)); return values.get(ref); } };
  let dispatcher = new CallbackDispatcher(options); t.after(() => dispatcher.close());
  dispatcher.enqueue({ id: "stable", body: "{}", caseId: "case", claimIds: ["claim"] });
  assert.equal((await dispatcher.deliver("stable", { invalidAuth: true })).status, 401);
  assert.equal((await dispatcher.deliver("stable", { invalidSignature: true })).status, 400);
  await dispatcher.close(); dispatcher = new CallbackDispatcher(options);
  assert.equal((await dispatcher.deliver("stable")).status, 200);
  assert.equal((await dispatcher.deliver("stable", { duplicate: true })).attempt, 4);
  const persisted = fs.readFileSync(dispatcher.store.path, "utf8") + JSON.stringify(plan);
  for (const sensitive of [username, password, authorization, secret]) assert(!persisted.includes(sensitive));
  const changed = contract(plan.destination, { auth: { scheme: "basic", usernameRef, passwordRef: ref } });
  await dispatcher.close();
  assert.throws(() => new CallbackDispatcher({ ...options, contract: changed }), /contract mismatch/);
});

test("callback Basic auth fails closed on inline, missing and malformed credentials before I/O", async (t) => {
  const auth = { scheme: "basic", usernameRef, passwordRef };
  for (const invalid of [{ ...auth, password: "inline" }, { ...auth, usernameRef: "inline" }, { scheme: "bearer", usernameRef, passwordRef }, null]) {
    assert.throws(() => contract("http://127.0.0.1/x", { auth: invalid }), /authentication/);
  }
  assert.throws(() => contract("http://127.0.0.1/x", { headers: { authorization: "Basic inline" } }), /header/);
  const plan = contract("http://127.0.0.1/x", { auth, signing: { scheme: "none" } });
  let calls = 0;
  const values = new Map([[usernameRef, "owned"], [passwordRef, undefined]]);
  const dispatcher = new CallbackDispatcher({ directory: temp(t), worldId: "w-basic-negative", contract: plan, resolveSecret: ref => values.get(ref), fetchImpl: async () => { calls++; return new Response("ok"); } });
  t.after(() => dispatcher.close());
  dispatcher.enqueue({ id: "event", body: "{}", caseId: "case", claimIds: ["claim"] });
  await assert.rejects(dispatcher.deliver("event"), /credential/);
  values.set(passwordRef, "owned-password"); values.set(usernameRef, "invalid:name");
  await assert.rejects(dispatcher.deliver("event"), /credential/);
  assert.equal(calls, 0); assert.equal(dispatcher.inspect().events[0].attempts, 0);
  values.set(usernameRef, "owned"); assert.equal((await dispatcher.deliver("event")).accepted, true);
  assert.equal(calls, 1);
});

test('declared secondary HMAC supports legacy delivery headers while primary authentication stays SHA256',async t=>{
  const primary='sha256=5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843';
  const legacy='sha1=effcdf6ae5eb2fa2d27416d5f184df9c259a7c79';
  const signing={scheme:'hmac-sha256',secretRef:ref,additional:[{scheme:'hmac-sha1',header:'x-hub-signature'}]};
  const receiver=http.createServer(async(req,res)=>{
    let raw='';for await(const bytes of req)raw+=bytes;
    assert.equal(raw,'what do ya want for nothing?');assert.equal(req.headers['x-hub-signature'],legacy);
    res.statusCode=req.headers['x-hub-signature-256']===primary?200:401;res.end('ok');
  });
  await new Promise(resolve=>receiver.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>receiver.close(resolve)));
  const plan=contract(`http://127.0.0.1:${receiver.address().port}/callback`,{signing});
  const dispatcher=new CallbackDispatcher({directory:temp(t),worldId:'dual-signature',contract:plan,resolveSecret:()=> 'Jefe'});t.after(()=>dispatcher.close());
  dispatcher.enqueue({id:'event',body:'what do ya want for nothing?',caseId:'case',claimIds:['claim']});
  assert.equal((await dispatcher.deliver('event',{invalidSignature:true})).status,401);
  assert.equal((await dispatcher.deliver('event')).status,200);
  for(const value of [primary,legacy,'Jefe'])assert.ok(!fs.readFileSync(dispatcher.store.path,'utf8').includes(value));
  for(const additional of [[{scheme:'hmac-sha1',header:'authorization'}],[{scheme:'hmac-sha1',header:'x-hub-signature-256'}],[{scheme:'hmac-md5',header:'x-secondary'}],Array(3).fill({scheme:'hmac-sha1',header:'x-secondary'})])assert.throws(()=>contract(plan.destination,{signing:{...signing,additional}}));
  assert.throws(()=>contract(plan.destination,{signing,headers:{'x-hub-signature':'inline'}}),/reserved/);
  assert.throws(()=>contract(plan.destination,{signing:{scheme:'none',additional:[]}}),/primary/);
});
test("public GitHub HMAC test vector and exact UTF-8 Standard Webhooks bytes", () => {
  assert.equal(
    callbackSignature({
      scheme: "hmac-sha256",
      secret: "It's a Secret to Everybody",
      body: "Hello, World!",
    }),
    "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17",
  );
  const bytes = randomBytes(32),
    secret = "whsec_" + bytes.toString("base64"),
    body = '{ "unicode": "é☃" }\n';
  const expected =
    "v1," +
    createHmac("sha256", bytes)
      .update("event-a.123." + body)
      .digest("base64");
  assert.equal(
    callbackSignature({
      scheme: "standardwebhooks-v1",
      secret,
      eventId: "event-a",
      timestamp: 123,
      body,
    }),
    expected,
  );
  assert.notEqual(
    callbackSignature({
      scheme: "standardwebhooks-v1",
      secret,
      eventId: "event-a",
      timestamp: 123,
      body: JSON.stringify(JSON.parse(body)),
    }),
    expected,
  );
});
test("real callback HTTP: invalid signature, retry, explicit duplicate, stable raw payload and durable receipts", async (t) => {
  const directory = temp(t),
    secret = "whsec_" + randomBytes(32).toString("base64"),
    received = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const expected = callbackSignature({
      scheme: "standardwebhooks-v1",
      secret,
      eventId: req.headers["webhook-id"],
      timestamp: Number(req.headers["webhook-timestamp"]),
      body: raw,
    });
    received.push({ body: raw, id: req.headers["webhook-id"] });
    res.statusCode = expected === req.headers["webhook-signature"] ? 200 : 401;
    res.end("private response");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const plan = contract(`http://127.0.0.1:${server.address().port}/callback`),
    opts = {
      directory,
      worldId: "w-callback",
      contract: plan,
      resolveSecret: (r) => {
        assert.equal(r, ref);
        return secret;
      },
    };
  let d = new CallbackDispatcher(opts);
  t.after(() => d.close());
  const input = {
    id: "stable-event",
    body: '{ "x": 1, "text":"☃" }\n',
    caseId: "case-a",
    claimIds: ["claim-a"],
  };
  d.enqueue(input);
  assert.equal(
    (await d.deliver(input.id, { invalidSignature: true })).status,
    401,
  );
  assert.equal((await d.deliver(input.id)).accepted, true);
  await assert.rejects(d.deliver(input.id), /explicit duplicate/);
  await d.close();
  d = new CallbackDispatcher(opts);
  assert.equal(d.enqueue(input).status, "delivered");
  const replay = await d.deliver(input.id, { duplicate: true });
  assert.equal(replay.accepted, true);
  assert.equal(replay.attempt, 3);
  assert.equal(new Set(received.map((r) => r.body)).size, 1);
  assert.equal(new Set(received.map((r) => r.id)).size, 1);
  const saved = fs.readFileSync(d.store.path, "utf8");
  assert(!saved.includes(secret));
  assert(!saved.includes("private response"));
  assert(!saved.includes("v1,"));
  assert.throws(
    () => d.enqueue({ ...input, body: "different" }),
    /identity conflict/,
  );
});
test("callback ambiguity recovers durable sending intent; retries remain bounded and case-bound", async (t) => {
  const directory = temp(t),
    plan = contract("http://127.0.0.1:12345/callback", {
      signing: { scheme: "none" },
      retry: { maxAttempts: 2, delaysMs: [0] },
    });
  let d = new CallbackDispatcher({
    directory,
    worldId: "w-crash",
    contract: plan,
    fetchImpl: async () => new Response("ok"),
  });
  d.enqueue({ id: "event", body: "raw", caseId: "case", claimIds: ["claim"] });
  // Persist the exact pre-I/O crash state; recovery cannot assume delivery failed.
  d.store.state.events[0].status = "sending";
  d.store.state.events[0].attempts = 1;
  d.store.save();
  await d.close();
  d = new CallbackDispatcher({
    directory,
    worldId: "w-crash",
    contract: plan,
    fetchImpl: async () => new Response("ok"),
  });
  t.after(() => d.close());
  assert.equal(d.inspect().events[0].status, "uncertain");
  const r = await d.deliver("event");
  assert.equal(r.attempt, 2);
  assert.equal(r.caseId, "case");
  assert.deepEqual(r.claimIds, ["claim"]);
  await assert.rejects(
    d.deliver("event", { duplicate: true }),
    /attempt limit/,
  );
});
test("unselected origins, unsupported signature schemes, header overrides and oversized bodies fail explicitly", async (t) => {
  assert.throws(
    () =>
      compileCallbackContract({
        apiVersion: "worlds.dev/v1alpha1",
        kind: "CallbackContract",
        metadata: { name: "a" },
        destination: "https://provider.invalid/x",
      }),
    /allowed origin/,
  );
  assert.throws(
    () => contract("http://127.0.0.1/x", { signing: { scheme: "invented" } }),
    /Unsupported/,
  );
  assert.throws(
    () =>
      contract("http://127.0.0.1/x", {
        headers: { "webhook-signature": "anything" },
      }),
    /reserved/,
  );
  const plan = contract("http://127.0.0.1/x", {
    signing: { scheme: "none" },
    maxBodyBytes: 2,
  });
  const d = new CallbackDispatcher({
    directory: temp(t),
    worldId: "w-bounds",
    contract: plan,
  });
  t.after(() => d.close());
  assert.throws(
    () =>
      d.enqueue({
        id: "event",
        body: "big",
        caseId: "case",
        claimIds: ["claim"],
      }),
    /bounded/,
  );
});
test("HTTP redirect does not forward a signed callback to another destination", async (t) => {
  let secondRequests = 0;
  const second = http.createServer((_q, r) => {
    secondRequests++;
    r.end("unexpected");
  });
  await new Promise((r) => second.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => second.close(r)));
  const first = http.createServer((_q, r) => {
    r.writeHead(307, {
      location: `http://127.0.0.1:${second.address().port}/other`,
    });
    r.end();
  });
  await new Promise((r) => first.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => first.close(r)));
  const plan = contract(`http://127.0.0.1:${first.address().port}/callback`);
  const d = new CallbackDispatcher({
    directory: temp(t),
    worldId: "w-redirect",
    contract: plan,
    resolveSecret: () => "whsec_" + Buffer.alloc(32, 1).toString("base64"),
  });
  t.after(() => d.close());
  d.enqueue({ id: "event", body: "{}", caseId: "case", claimIds: ["claim"] });
  assert.equal((await d.deliver("event")).accepted, false);
  assert.equal(secondRequests, 0);
});

test("actual process death after receiver acceptance retains ambiguous delivery and stable identity on retry", async (t) => {
  const { spawn } = await import("node:child_process");
  const directory = temp(t);
  let requests = 0,
    firstReceived;
  const first = new Promise((r) => {
    firstReceived = r;
  });
  const seen = [];
  const receiver = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    seen.push(raw);
    requests++;
    if (requests === 1) {
      firstReceived();
      return;
    }
    res.end("ok");
  });
  await new Promise((r) => receiver.listen(0, "127.0.0.1", r));
  t.after(() => {
    receiver.closeAllConnections();
    return new Promise((r) => receiver.close(r));
  });
  const plan = contract(
    `http://127.0.0.1:${receiver.address().port}/callback`,
    { signing: { scheme: "none" }, retry: { maxAttempts: 3, delaysMs: [0] } },
  );
  const options = { directory, worldId: "w-killed", contract: plan };
  const source = `import{CallbackDispatcher}from ${JSON.stringify(new URL('../src/core/callbacks.mjs',import.meta.url).href)};const d=new CallbackDispatcher(JSON.parse(process.env.PW_CALLBACK_FIXTURE));d.enqueue({id:'stable',body:'same raw event',caseId:'case',claimIds:['claim']});await d.deliver('stable');await d.close();`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
    env: { ...process.env, PW_CALLBACK_FIXTURE: JSON.stringify(options) },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (c) => {
    stderr += c;
  });
  const exited = new Promise((r) => child.once("close", r));
  const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
  t.after(() => {
    clearTimeout(timer);
    child.kill("SIGKILL");
  });
  await Promise.race([
    first,
    exited.then(() => {
      throw new Error("Child exited before request: " + stderr);
    }),
  ]);
  child.kill("SIGKILL");
  await exited;
  clearTimeout(timer);
  const d = new CallbackDispatcher(options);
  t.after(() => d.close());
  assert.equal(d.inspect().events[0].status, "uncertain");
  const result = await d.deliver("stable");
  assert.equal(result.accepted, true);
  assert.equal(result.attempt, 2);
  assert.deepEqual(seen, ["same raw event", "same raw event"]);
});
