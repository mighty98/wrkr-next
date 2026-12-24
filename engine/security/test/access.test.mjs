// Who may call this handler? The engine picks handlers and code, the AI reads them a page at a
// time. What it suspects is tried on a running copy: shown there it is a finding, else a question for a person.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Triage, decided, pages, pagePrompt, TEST_SCHEMA } from "../lib/triage.mjs";
import { alone } from "../../../cli/verify/alone.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wrkr-access-"));
process.env.WRKR_CACHE_DIR = path.join(dir, "cache");
fs.writeFileSync(path.join(dir, "orders.js"), Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`).join("\n"));
const q = (name, start, end, more = []) => ({ id: name, file: "orders.js", line: start, end_line: end, message: `\`${name}\` returns data to whoever asks.`, severity: "high", context: [{ file: "orders.js", start, end, why: "the function" }, ...more] });

test("handlers that sit together share a page, each line once, until the page is full", () => {
  const rule = { file: "orders.js", start: 1, end: 5, why: "a rule the app sets for many routes" };
  const list = [q("a", 10, 40, [rule]), q("b", 41, 80, [rule]), q("c", 100, 480), q("d", 481, 500)];
  const p = pages(list);
  assert.deepEqual(p.map((x) => x.map((y) => y.id)), [["a", "b"], ["c", "d"]]);
  const text = pagePrompt(dir, p[0]);
  assert.match(text, /^Handlers:\n1\. orders\.js:10-40 .*\n2\. orders\.js:41-80 /);
  assert.equal(text.split("| line 3\n").length, 2, "a rule both handlers fall under is shown once");
});

test("an answer lands on its handler; a page without an answer is said so; without a run nothing is a finding, however sure the reader", async () => {
  const report = { findings: [], notes: [], questions: [q("a", 10, 40), q("b", 41, 80), q("c", 500, 900)] };
  const asked = [];
  const ask = async (stage, system, prompt) => {
    asked.push(prompt);
    if (/orders\.js:500-900/.test(prompt)) return null;
    const p = { handler: 2, issue: "idor", rule: "line 12", line: 44, confidence: 90, reason: "Loads any order.", exploit: "GET /orders/2", fix: "check the owner" };
    return { problems: [p, { ...p, handler: 7 }, { ...p, handler: 1, line: 3, confidence: 70 }], unclear: [] };
  };
  await new Triage({ root: dir, ask }).run(report);
  assert.equal(asked.length, 2);
  assert.deepEqual(report.findings, []);
  assert.deepEqual(report.questions.map((x) => [x.id, x.rule, x.cwe, x.line, x.ai.confidence]), [["b", "idor", 639, 44, 90], ["a", "idor", 639, 10, 70]]);
  assert.equal(report.questions[0].message, "Loads any order. Not settled by a run: nothing here can run the project.");
  assert.ok(report.notes.includes("access: 2 of 3 request handlers read for who may call them; 2 looked wrong: 0 shown on a running copy, 0 cleared by it, 2 to ask a person about"), report.notes.join("; "));
});

const SERVER = `
const http = require("node:http"), fs = require("node:fs");
const users = { ann: "a1", bob: "b1" }, orders = { 1: { of: "ann", total: 41.5 }, 2: { of: "bob", total: 7 } };
http.createServer((req, res) => {
  const me = /me=(\\w+)/.exec(req.headers.cookie ?? "")?.[1], url = new URL(req.url, "http://x"), say = (s, b, h = {}) => { res.writeHead(s, { "content-type": "application/json", ...h }); res.end(JSON.stringify(b)); };
  if (url.pathname === "/login") { let b = ""; req.on("data", (d) => (b += d)).on("end", () => { const f = new URLSearchParams(b); users[f.get("name")] === f.get("password") ? say(200, {}, { "set-cookie": "me=" + f.get("name") }) : say(401, {}); }); return; }
  const o = orders[url.pathname.split("/")[2]];
  if (url.pathname === "/") { fs.writeFileSync("touched", "x"); return say(200, {}); }
  if (!me) return say(401, {});
  if (!o) return say(404, {});
  if (url.pathname.startsWith("/nowhere/")) return say(404, {});
  if (url.pathname.startsWith("/orders/") && o.of !== me) return say(403, {});
  say(200, o);
}).listen(process.env.PORT);
`;

test("a run on a copy decides: refused clears it, given makes it a finding, and a test that does not get there says nothing", async () => {
  const app = path.join(dir, "app");
  fs.mkdirSync(app);
  fs.writeFileSync(path.join(app, "package.json"), JSON.stringify({ name: "shop", scripts: { start: "node server.js" }, dependencies: { express: "4" } }));
  fs.writeFileSync(path.join(app, "server.js"), SERVER);
  const text = { kind: "request", method: "GET", headers: "", body: "", must: "it is so" };
  const signIn = (name, password) => [{ method: "POST", path: "/login", headers: '{"content-type":"application/x-www-form-urlencoded"}', body: `name=${name}&password=${password}` }];
  const tests = (at, password = "b1") => ({
    owner: { ...text, path: `/${at}/1`, before: signIn("ann", "a1"), holds: "result.body.total === 41.5" },
    other: { ...text, path: `/${at}/2`, before: signIn("bob", password), holds: "result.body.total === 7" },
    run: { ...text, path: `/${at}/1`, before: signIn("bob", password), holds: "[401, 403, 404].includes(result.status)" },
    given: "result.body.total === 41.5",
    untested: "",
  });
  const report = { findings: [], notes: [], questions: [1, 2, 3, 4].map((n) => ({ ...q(`h${n}`, n, n), file: "server.js", context: [{ file: "server.js", start: n, end: n, why: "the function" }] })) };
  const ask = async (stage, system, prompt, schema) => {
      if (schema === TEST_SCHEMA && /YOUR FIRST TESTS/.test(prompt)) {
        assert.match(prompt, /"headers": "\{\\"content-type\\"[^]*"before": \[\s*\{\s*"status": 401/, "the request as it was written, and what the sign-in was answered");
        return { tests: [{ n: 1, ...tests(second) }] };
      }
      if (schema === TEST_SCHEMA) return { tests: [{ n: 1, ...tests("invoices") }, { n: 2, ...tests("orders") }, { n: 3, ...tests("orders", "wrong") }, { n: 4, owner: null, other: null, run: null, given: "", untested: "Signing in gives a token in the answer, not a cookie." }] };
      return { problems: [1, 2, 3, 4].map((handler) => ({ handler, issue: "idor", rule: "of", line: handler, confidence: 95, reason: "Not checked.", exploit: "GET", fix: "check" })), unclear: [] };
  };
  const second = "nowhere"; // the third suspicion's second try does not get there either
  const copy = alone(app);
  assert.equal(copy.why, undefined);
  try {
    await new Triage({ root: app, ask, prove: copy.ask }).run(report);
  } finally {
    await copy.stop();
  }
  assert.deepEqual(report.findings.map((f) => [f.id, f.confidence, f.message]), [["h1", "verified", "Not checked. Tried: on a running copy it is given: GET /invoices/1 answered 200."]]);
  assert.deepEqual(report.dismissed.map((f) => [f.id, f.ai.run]), [["h2", "on a running copy it is refused (403)"]]);
  assert.deepEqual(report.questions.map((f) => [f.id, f.ai.run]), [["h3", 'the test did not get there: "it is so" is not so (it answered 404, after 200)'], ["h4", "Signing in gives a token in the answer, not a cookie."]]);
  assert.ok(!fs.existsSync(path.join(app, "touched")), "the project's own folder is never run");
});

test("a refusal counts only for somebody who is signed in, and only a thing that was given makes a finding", () => {
  const held = { test: { must: "x" }, proof: { verdict: "cleared", head: { value: { status: 403 } } } };
  const run = { ...held, test: { ...held.test, before: [{ path: "/login" }] } };
  assert.equal(decided({ owner: held, run }).says, "open");
  assert.equal(decided({ owner: held, other: held, run }).says, "cleared");
  assert.equal(decided({ owner: held, run: held }).says, "cleared", "nobody in particular asked");
  const not = { ...held, proof: { verdict: "new", head: { value: { status: 302 } } } };
  assert.equal(decided({ owner: held, run: not, given: not }).says, "open", "not refused as expected, and nothing given: a redirect to somewhere");
  assert.equal(decided({ owner: held, run: not, given: held }).says, "breaks");
  assert.equal(decided({ owner: held, run: not, given: held, idle: held }).says, "open", "it was so already");
  assert.equal(decided({ owner: held, run: not, given: held, idle: not }).says, "breaks");
});

test("a finding of the engine is followed through the code by the reading a review uses, and that decides what becomes of it", async () => {
  const app = path.join(dir, "notes");
  fs.mkdirSync(app);
  fs.writeFileSync(path.join(app, "notes.js"), "if (!/^[a-z]+$/.test(name)) return res.end();\nfs.readFileSync(name);\nfs.readFileSync(other);\nres.cookie('a', 'b');\n");
  const settled = (n, happens, kind, more) => ({ n, walk: ["notes.js:1"], happens, stopped_by: null, before: "new", meant: "no", who: "a reader", when: "on request", way: "anybody may ask for a note", reached: "ordinary", change: "Check it.", kind, severity: "medium", same_as: null, title: "t", why: `Why ${n}.`, run: null, untested: "no run", ...more });
  const answer = { settled: [
    settled(1, "no", "noise", { stopped_by: { file: "notes.js", line: 1, code: "if (!/^[a-z]+$/.test(name)) return res.end();" } }),
    settled(2, "yes", "breaks"), settled(3, "yes", "less"), settled(4, "no", "noise", { stopped_by: { file: "notes.js", line: 1, code: "not in the file" } }), settled(5, "yes", "breaks", { same_as: 2 }),
  ] };
  fs.writeFileSync(path.join(dir, "agent.mjs"), `import readline from "node:readline";
const say = (m) => console.log(JSON.stringify({ jsonrpc: "2.0", ...m }));
for await (const l of readline.createInterface({ input: process.stdin })) { const m = JSON.parse(l);
  if (m.method === "session/prompt") say({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ${JSON.stringify(JSON.stringify(answer))} } } } });
  if (m.id !== undefined) say({ id: m.id, result: m.method === "session/new" ? { sessionId: "s" } : { protocolVersion: 1, stopReason: "end_turn" } }); }
`);
  const f = (id, line, more) => ({ id, kind: "code", rule: "path-traversal", title: "Path traversal", severity: "high", confidence: "reachable", file: "notes.js", line, message: "A value reaches a path.", ...more });
  const report = { notes: [], questions: [], findings: [f("a", 2), f("b", 3), f("c", 4), f("d", 3), f("h", 4, { title: "The same path, read again" }), f("e", 9, { kind: "dependency" }), f("g", 9, { kind: "secret" })] };
  process.env.WRKR_AGENT_CMD = `"${process.execPath}" "${path.join(dir, "agent.mjs")}"`;
  const t = new Triage({ root: app });
  try {
    await t.run(report);
  } finally {
    t.close();
    delete process.env.WRKR_AGENT_CMD;
  }
  assert.deepEqual(report.findings.map((x) => x.id), ["e", "g", "b"], "what is a fact stays without being asked about");
  assert.deepEqual([report.findings[2].message, report.findings[2].severity, report.findings[2].fix], ["A value reaches a path. Why 2. The same mistake: The same path, read again (notes.js:4).", "medium", "Check it."]);
  assert.deepEqual(report.dismissed.map((x) => [x.id, x.ai.stopped_by.line]), [["a", 1]], "a line that is there clears it");
  assert.deepEqual([report.hardening, report.questions].map((l) => l.map((x) => x.id)), [["c"], ["d"]], "a line that is not there clears nothing");
  assert.ok(report.notes[0].startsWith("findings: 5 of 5 followed through the code: 1 do harm, 1 are advice, 1 dropped, 1 not settled, 1 tell of one of these again and stand under it"), report.notes[0]);
});
