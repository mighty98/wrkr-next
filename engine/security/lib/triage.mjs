// What a person's own AI adds to a scan (`wrkr security` with an AI set up). The engine names places and what flows to
// them; here it is decided which of them matter:
//   its findings    go as suspicions into the reading that also settles a review's (engine/reading `settle`): the code
//                   is walked with lookups in the whole project, and only what is followed to its end stays a finding
//   its questions   who may call each request handler: read a page of handlers at a time, then tried on a running copy
// The calls are the review's (engine/review/src/model/llm.js): your coding agent, or your key.

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { alike, runnable, settle, sorted } from "../../reading/index.js";
import { all, hide, ours, own, project, proving, ready, secretsIn, together, written } from "../../secrets/index.js";
import { QUESTION, SCHEMA } from "../../secrets/judge.js";
import { REQUEST_IS, REQUEST_RUN } from "../../reading/prompts.js";
import { LOOKUPS, lookUp } from "../../reading/lookup.js";
import { git, revParse } from "../../review/src/source/git.js";
import { Repo } from "../../review/src/source/repo.js";
import { DEFAULT_MODELS, Ledger, agentMode, callJSON, closeAgent, lookJSON, setAgentCwd } from "../../review/src/model/llm.js";

// Questions, not findings: who may call these handlers, and is the record each touches the caller's?
// Asked for a page of handlers that sit together, so the app's own rule (what the others check)
// is in front of the model when it reads the one that does not.
export const QUESTION_SYSTEM = `You check the request handlers of an application for missing access control, for a developer who will act on your answer.
You get a page of code an analyzer picked: numbered handlers with their route, annotations or middleware, the class they belong to, the functions they call, and the rules the app sets for many routes at once.
Look for two problems only:
- idor: the client names a record (an id, a username, an account number) that belongs to one person, team or tenant, and nothing makes sure the caller is one of them before it is returned or changed.
- missing-authorization: the action or data is for some people only, and no check for them applies to this handler.
First work out who the kinds of users are and what the app's own rules are: the check most handlers here make, an owner, user or tenant field on the record, a role that belongs to one organization or region, a current-user argument, a rule for a path prefix. Then read every handler against them and report the ones that break a rule: the one that skips the check its neighbours make, checks the wrong record, trusts an id, role or header the client sends about itself, checks after the work is done, or accepts the current user and never uses it.
Follow the calls: a check inside a called function shown on the page counts. A sign-in check alone does not answer idor.
Do not report: a handler whose rule is enforced by an annotation, by middleware or by a rule for many routes; data that is open by design (a public catalogue, a health check, signing in or up); staff reading shared work data; a stricter rule you would like but the app does not have; any other weakness (injection, redirect, file handling, validation).
What you are given is complete, except where a handler lists functions under "Called but not shown": when only such a function could hold the check, put the handler under "unclear" instead.
For each problem: "rule" quotes the app's own rule from the code, or names the owner of the record; "line" is the line where the unchecked load or action happens; "exploit" is the request an attacker sends and what they get; "fix" is the specific change.`;

export const QUESTION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["problems", "unclear"],
  properties: {
    problems: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["handler", "issue", "rule", "line", "confidence", "reason", "exploit", "fix"],
        properties: {
          handler: { type: "integer", description: "the handler's number on the page" },
          issue: { type: "string", enum: ["idor", "missing-authorization"] },
          rule: { type: "string", description: "the app's own rule this breaks, quoted from the code with its line, or the field that says whose record it is" },
          line: { type: "integer", description: "line of the unchecked load or action" },
          confidence: { type: "integer", description: "0-100" },
          reason: { type: "string", description: "one or two sentences" },
          exploit: { type: "string", description: "the request an attacker sends and what they get" },
          fix: { type: "string", description: "specific code change" },
        },
      },
    },
    unclear: { type: "array", items: { type: "integer" }, description: "handlers that cannot be judged without a function that is not shown" },
  },
};
const ISSUES = {
  idor: { cwe: 639, title: "One user can reach another user's record" },
  "missing-authorization": { cwe: 862, title: "An action anyone can take" },
};

function cacheDir() {
  const base = process.env.WRKR_CACHE_DIR || path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "wrkr");
  const d = path.join(base, "ai");
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/** Lines of code one prompt carries. */
const PAGE = 420;

/** The spans the engine picked for these findings (context: whole functions, route annotations, class headers), each line once. */
function spans(root, findings, budget = PAGE) {
  const byFile = new Map();
  for (const s of findings.flatMap((f) => f.context || [])) {
    if (!byFile.has(s.file)) byFile.set(s.file, []);
    byFile.get(s.file).push([s.start, s.end, s.why]);
  }
  let out = "";
  for (const [file, list] of byFile) {
    let text;
    try {
      text = fs.readFileSync(path.join(root, file), "utf8").split(/\r?\n/);
    } catch {
      continue;
    }
    list.sort((a, b) => a[0] - b[0]);
    out += ours`\n=== ${file}\n`;
    let last = 0;
    for (const [a, b, why] of list) {
      const from = Math.max(a, last + 1);
      if (from > b) continue;
      if (from > last + 1 || !last) out += ours`  ... (${why})\n`;
      for (let i = from; i <= b && budget > 0; i++, budget--) out += ours`${own(String(i).padStart(5))}| ${text[i - 1] ?? ""}\n`;
      last = b;
    }
  }
  return out;
}

/** Handlers that sit together, as many as fit on one page of code. */
export function pages(questions) {
  const out = [];
  let page = null;
  let lines = null;
  for (const q of questions) {
    const here = new Set((q.context || []).flatMap((s) => Array.from({ length: s.end - s.start + 1 }, (_, i) => `${s.file}:${s.start + i}`)));
    const joined = page && new Set([...lines, ...here]);
    if (!page || joined.size > PAGE) {
      page = [];
      lines = here;
      out.push(page);
    } else lines = joined;
    page.push(q);
  }
  return out;
}

/** The prompt for one page. */
export function pagePrompt(root, page) {
  const list = page.map((q, i) => ours`${own(i + 1)}. ${q.file}:${own(q.line)}-${own(q.end_line)} ${q.message}`).join("\n");
  return ours`Handlers:\n${list}\n\nCode:\n${spans(root, page)}`;
}

function excerpt(root, finding) {
  if (finding.context?.length) return spans(root, [finding]);
  // Lines around every step of the data path, merged per file, capped.
  const want = new Map();
  const add = (file, line) => {
    if (!file || !line) return;
    if (!want.has(file)) want.set(file, []);
    want.get(file).push(line);
  };
  for (const s of finding.trace || []) add(s.file, s.line);
  add(finding.file, finding.line);
  let out = "";
  let budget = 260; // lines
  for (const [file, lines] of want) {
    let text;
    try {
      text = fs.readFileSync(path.join(root, file), "utf8").split(/\r?\n/);
    } catch {
      continue;
    }
    const ranges = lines
      .map((l) => [Math.max(1, l - 30), Math.min(text.length, l + 12)])
      .sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const r of ranges) {
      const last = merged[merged.length - 1];
      if (last && r[0] <= last[1] + 3) last[1] = Math.max(last[1], r[1]);
      else merged.push([...r]);
    }
    out += ours`\n=== ${file}\n`;
    for (const [a, b] of merged) {
      for (let i = a; i <= b && budget > 0; i++, budget--) out += ours`${own(String(i).padStart(5))}| ${text[i - 1]}\n`;
      out += "  ...\n";
    }
  }
  return out;
}

// The engine follows data; whether it does harm here is settled by the reading that settles the suspicions of a review.
// What its reader has to know of the engine, and what harm is when somebody means it:
const ENGINE = `The suspicions come from an engine that follows data through the code. It is sure of the places it names and not of what they mean: it does not know a check it has no name for, who can reach the code, or whether what comes in could really be what it takes it for.
A suspicion is about its line. The value the engine names is one way to it. Where that way is stopped, look whether another value from outside gets to the same line unchecked; when one does, the answer is "yes", and title and why tell that one.
What stops it is code on the way to that line or around it, that checks, converts or limits the value or never lets it get there. A comment stops nothing. Neither does it that the same person could get the same thing another way, or that few people get that far.
It happens when it happens in a setup the project itself brings, used as it is brought: its deployment files, its seed, a value written in the code that is used when no setting is given. It also happens when it needs a bad day: a database that fails, a broken upload, a call that is answered with an error do occur.
Being let in is not being trusted: a signed-in user, an employee, a partner with a key can each be the one who attacks. Ask what this gives them beyond what their role gives them anyway.
A protection is there for one moment. A password hash is for the day the table is copied, an HttpOnly cookie for the day a script runs in the page, encryption for the day somebody gets at the store, a kept-back error for somebody who looks for a way in. Judge a missing or weak protection at its moment, and ask what gets out then.
Here something "breaks" when somebody then gets in, gets at or changes what they should not, or can keep others out. It is "less" when what they get is of little worth, and "noise" only when they get nothing.`;
const AS_IT_IS = `# THE CHANGE
There is none: the project as it is now is looked at. Count every line as changed, and answer "new" for before and "no" for meant: a hole that somebody left on purpose is a hole.
${ENGINE}`;
const ON_A_CHANGE = `# THE CHANGE
The suspicions are on lines that were changed; how their file was changed is shown with them. For before, say whether the same went wrong in the old code. Answer "no" for meant: a hole that somebody left on purpose is a hole. Both versions of the project are started here, whole. The run is a request to them, with the value an attacker would send, and holds looks at what came back: it shows that the harm can be done from outside, which a call to one piece of the code does not. Write another kind only when no request gets to the line.
${ENGINE}`;

/** A finding of the engine in the words of a suspicion: where the value begins, what is sent, the way it takes. */
export function suspicion(f) {
  const at = (s) => ours`${s.note} (${s.file}:${own(s.line)})`;
  return {
    file: f.file, line: f.line, wrong: ours`${f.title}. ${f.message}`,
    test: { start: f.source ? at(f.source) : ours("the project as it is"), do: f.attack || ours("use it as it is"), must: ours("nothing of that works"), gets: together((f.trace || []).map(at), "; ") || f.snippet },
    look_up: f.trace?.length ? ours("anything on the way that checks, limits, converts or fixes the value, and who can send it") : "",
  };
}

// An access problem is not taken on a reader's word, however sure: somebody signs in on a running copy and asks for
// what is not theirs. The reader writes that as the tests every part of thewrkr writes (engine/ARCHITECTURE.md).
export const TEST_SYSTEM = `Readers of an application's request handlers suspect that some of them let the wrong person in. For each suspicion write requests that settle it on a running copy of this project, set up the way its own documentation says (its seed has run, when it has one). You can look things up in the whole project. Look up how somebody signs in and what that request looks like (form fields or JSON, where it answers), which accounts the seed or the setup makes, with which passwords and roles, which records belong to whom and which ids they get, or how signing up makes an account; and follow the suspected handler to what it returns.

Two people: the one who may have the thing ("owner"), and the one who may not ("other").
For each suspicion write down:
1. n: its number.
2. owner: the owner asks for the thing, with the same request the suspicion is about, and gets it. It shows that the thing is there.
3. other: the other, signed in the same way as in "run", asks for something that is their own or open to them, and gets it. It shows that they are signed in. null when "run" is sent by nobody in particular.
4. run: the other asks for the thing. It must be refused.
5. given: a JavaScript expression over the same answer as run's, true when the other did get the thing after all: its own words or numbers are in the answer. That an answer is not a refusal does not show that something was given.
6. untested: "" or, when these cannot be written, what is missing, in one sentence; owner, other and run are null then, given is "".

Each of the three is a request: { "kind": "request", "as", "method", "path", "headers", "body", "before", "must", "holds" }. It starts with everybody signed out. ${REQUEST_IS} a form is sent as text with its content-type header. "must" is one plain sentence that has to be true. "holds" says the same as a JavaScript expression over result, { status, headers, body }: for owner and other that the thing itself came back (its own words or numbers, from the seed), for run that it did not and was refused. An answer that carries the thing never counts as refused; an error of the server (500) is no refusal either. A redirect says nothing until you look where it leads (result.headers.location): a refusal can be one, and so can the way to the sign-in page.
When the suspicion is about a change and not about reading, the change goes last into "before", and the request itself reads what it changed, as somebody who may read it: signed in in "before", under its own name in "as". The owner and the other each write a value of their own, so that one cannot be taken for the other. Every request is sent to a project that starts anew, with nothing left of the others but what a database keeps.
Take requests that only read where one shows the problem. Never guess an account, a password or an id: what you did not find is missing.`;

const AGAIN = `You wrote these tests once before. They ran, and those below did not get to the question: something that had to be so was not. Below is each request as you wrote it, and what came back: the answer to it, and under "before" the answers to the requests before it, in order. A run is right about what happens. A 405 says that the address takes no such request: a form can be sent elsewhere than its page suggests (in Remix and React Router the action of an index route answers at ?index). A redirect is no success by itself: it can lead to the sign-in page. Find out why, in the project, and write the tests anew; or say in "untested" what is missing. You have this one try.`;

ours(ENGINE, AS_IT_IS, ON_A_CHANGE, QUESTION_SYSTEM, TEST_SYSTEM, AGAIN, ...Object.values(ISSUES).map((x) => x.title));

const orNull = (schema) => ({ anyOf: [schema, { type: "null" }] });
export const TEST_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["tests"],
  properties: {
    tests: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["n", "owner", "other", "run", "given", "untested"],
        properties: { n: { type: "integer" }, owner: orNull(REQUEST_RUN), other: orNull(REQUEST_RUN), run: orNull(REQUEST_RUN), given: { type: "string" }, untested: { type: "string" } },
      },
    },
  },
};
all(QUESTION_SCHEMA); all(TEST_SCHEMA);

/**
 * What the run says of a suspicion: { says: "breaks" | "cleared" | "open", why }. The refusal only means something when
 * the thing was there and the one who asked was signed in, so both are shown first.
 */
export function decided({ owner, other, run, given, idle }) {
  const held = (t) => t?.proof?.verdict === "cleared";
  const told = (t) => t?.proof?.head?.why || t?.untested || (t?.proof?.head?.value ? ours`it answered ${t.proof.head.value.status}${t.proof.head.before ? ours`, after ${t.proof.head.before.map((b) => b.status).join(", ")}` : ""}` : ours("it was not run"));
  if (!owner || !run) return { says: "open", why: ours("no test was written") };
  if (!held(owner)) return { says: "open", why: ours`the test did not get there: "${owner.test.must}" is not so (${told(owner)})` };
  if (run.test.before?.length && !other) return { says: "open", why: ours("the test does not show that the one who asks is signed in") };
  if (other && !held(other)) return { says: "open", why: ours`the test did not get there: "${other.test.must}" is not so (${told(other)})` };
  if (held(run) && !held(given)) return { says: "cleared", why: ours`on a running copy it is refused (${run.proof.head.value.status})` };
  if (held(given) && held(idle)) return { says: "open", why: ours("what the test looks for was there before anybody did anything") };
  if (!held(run) && held(given)) return { says: "breaks", why: ours`on a running copy it is given: ${run.test.method} ${run.test.path} answered ${run.proof.head.value.status}` };
  return { says: "open", why: ours`it was neither refused nor plainly given (${told(run)})` };
}

/** A page's answer as things to check, each on its handler. */
export function broken(page, answer) {
  return (answer.problems || []).flatMap((p) => {
    const q = page[p.handler - 1];
    if (!q || !ISSUES[p.issue] || !p.rule) return [];
    const line = p.line >= q.line && p.line <= q.end_line ? p.line : q.line;
    return [{ ...q, ...ISSUES[p.issue], rule: p.issue, line, end_line: line, message: p.reason, attack: p.exploit, fix: p.fix, ai: { verdict: "true_positive", confidence: p.confidence, rule: p.rule, reason: p.reason, exploit: p.exploit, fix: p.fix, model: answer.model } }];
  });
}

/**
 * What a run on both versions adds to the walk through the code. A test that held before the change and does not now is
 * proof. One that holds is not yet all clear, as it may have asked in the wrong way: without a line that stops it, that
 * is not settled. One that failed on both versions, or could not be sent, says nothing here.
 */
export function weighed(s) {
  const ran = s.proof?.verdict;
  if (!ran || ran === "broken") return ran ? { ...s, says: "breaks", ran: ours`Tried on both versions: ${s.test.must} It was so before the change and is not now.` } : s;
  if (ran === "cleared" && !s.stopped) return { ...s, says: "open", ran: ours`A request that was to show it did not: ${s.test.must}` };
  return { ...s, says: sorted({ ...s, proof: null }) };
}

const byFile = (list) => {
  const files = new Map();
  for (const x of list) files.set(x.file, [...(files.get(x.file) ?? []), x]);
  return [...files.values()];
};

const LONGEST = 400_000; // letters of one file
/** The text of a file; null when it is none, undefined when it is too long to be read. */
function readText(file) {
  try {
    const text = fs.readFileSync(file, "utf8");
    return text.includes("\0") ? null : text.length > LONGEST ? undefined : text.replaceAll("\r\n", "\n");
  } catch {
    return null;
  }
}

/** Run fn over a list, n at a time. */
async function each(list, n, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => {
    while (next < list.length) await fn(list[next++]);
  }));
}

export class Triage {
  /**
   * prove: runs request tests on a copy of the project, (suspicions) => the same with `proof`; null when nobody can.
   *   Given a base, it asks the version before the change as well.
   * base: the commit the change is compared with; null when the project as it is is looked at.
   * ask: (stage, system, user, schema, looks) => the answer, in place of the AI set up here (tests).
   */
  constructor({ root, maxUsd = Number(process.env.WRKR_AI_MAX_USD || 0.5), log = () => {}, prove = null, ask = null, base = null }) {
    this.root = path.resolve(root);
    this.maxUsd = maxUsd;
    this.log = log;
    this.prove = proving(prove);
    this.base = base && (git(this.root, ["merge-base", base, "HEAD"], { allowFail: true })?.trim() || revParse(this.root, base));
    if (ask) this.ask = ask;
    this.ledger = new Ledger();
    this.model = DEFAULT_MODELS.judge;
    // one after the other on an agent: it is one program on this computer
    this.concurrency = agentMode() ? 1 : 8;
    setAgentCwd(this.root);
  }

  get repo() {
    return (this.view ??= new Repo({ root: this.root, base: this.base, head: "WORKTREE" }));
  }

  get spent() {
    return this.ledger.total >= this.maxUsd;
  }

  /** One question to the AI; `looks`: it may look things up in the project. A page's answer is remembered by what was asked. */
  async ask(stage, system, user, schema, looks = false) {
    if (this.spent) return null;
    const call = { ledger: this.ledger, stage, model: this.model, system: [system], user, schema };
    if (looks) return (await lookJSON({ ...call, tools: LOOKUPS, run: (name, input) => lookUp(this.repo, name, input), maxTokens: 32000, turns: 12 })).json;
    const cp = path.join(cacheDir(), `${createHash("sha256").update(JSON.stringify([agentMode() ? process.env.WRKR_AGENT || process.env.WRKR_AGENT_CMD : this.model, system, user])).digest("hex")}.json`);
    if (fs.existsSync(cp)) return written(JSON.parse(fs.readFileSync(cp, "utf8")));
    const { json } = await callJSON({ ...call, effort: "low", maxTokens: 8000 });
    if (json) fs.writeFileSync(cp, JSON.stringify(json));
    return json;
  }

  /** A failure of one question is told and the rest goes on; one that will fail every question ends the triage. */
  failed(what, e) {
    if (e?.status === 401 || e?.agentFailed) throw e;
    this.log(`ai: ${what}: ${e.message}`);
  }

  /** The engine's findings, each with what the reading came to (`reading`); without one when nobody answered. */
  async settled(findings) {
    const out = new Map(findings.map((f) => [f, f]));
    await each(byFile(findings), this.concurrency, async (list) => {
      if (this.spent) return;
      try {
        const code = spans(this.root, list) || list.map((f) => excerpt(this.root, f)).join("\n");
        const saw = () => (this.base ? ours`${code}\n\n# HOW THE FILE WAS CHANGED\n${git(this.root, ["diff", "--unified=3", this.base, "--", list[0].file], { allowFail: true }) || own("(it is new)")}` : code);
        const { settled } = await settle({
          repo: this.repo, suspicions: list.map(suspicion), told: this.base ? ON_A_CHANGE : AS_IT_IS, saw, models: { judge: this.model }, ledger: this.ledger, concurrency: 1,
          // (No runs without a version before: a test that fails for another reason, a sign-in that did not work, would
          // pass for proof. Who gets at what is run with its own checks on that: `settle` below.)
          // (Each by itself, on versions that nothing has been changed on.)
          prove: this.base && this.prove ? async (all) => { const said = []; for (const s of all) said.push(...await this.prove([s])); return said; } : null,
        });
        const read = settled.map(weighed);
        for (const [first, later] of alike(read)) {
          (read[first - 1].also ??= []).push(ours`${list[later - 1].title} (${list[later - 1].file}:${own(list[later - 1].line)})`);
          read[later - 1].told = true;
        }
        list.forEach((f, i) => { if (!read[i].unsettled) out.set(f, { ...f, reading: read[i] }); });
      } catch (e) {
        this.failed(list[0].file, e);
      }
    });
    return [...out.values()];
  }

  /** The handlers of one page that break the app's access rules. */
  async answer(page) {
    const v = await this.ask("access", QUESTION_SYSTEM, pagePrompt(this.root, page), QUESTION_SCHEMA);
    return v && broken(page, v);
  }

  /** The tests of these suspicions, written by a reader who may look anything up in the project. */
  async tests(list, came = []) {
    const again = came.length ? ours`\n\n# YOUR FIRST TESTS\n${own(AGAIN)}\n\n${came.map((x, i) => ours`${own(i + 1)}. ${JSON.stringify(x, null, 1)}`).join("\n\n")}` : "";
    const user = ours`# THE SUSPICIONS\n${list.map((q, i) => ours`${own(i + 1)}. ${q.file}:${own(q.line)} ${q.title}\n   ${q.ai.reason}\n   Rule: ${q.ai.rule}\n   Request: ${q.ai.exploit}`).join("\n\n")}\n\n# WHAT THE READER SAW\n${spans(this.root, list)}${again}`;
    return (await this.ask("access test", TEST_SYSTEM, user, TEST_SCHEMA, true))?.tests ?? [];
  }

  /** Each suspicion with what a run said of it ({ says, why }), and its test. */
  async settle(named) {
    const out = [];
    for (const list of byFile(named)) {
      const first = await this.tried(list);
      // a test that ran and did not decide: its writer gets one more try, with what came back in hand
      const lost = first.filter((q) => q.says === "open" && q.test.run?.proof);
      const second = lost.length ? await this.tried(lost, lost.map((q) => Object.fromEntries(Object.entries(q.test).map(([k, x]) => [k, { ...x.written, came_back: x.proof.head }])))) : [];
      out.push(...first.map((q) => { const s = second[lost.indexOf(q)]; return s && Object.keys(s.test).length ? s : q; }));
    }
    return out;
  }

  /** One round: the tests of these suspicions written, run and weighed. */
  async tried(list, came = []) {
    let tests = [];
    try {
      tests = this.prove ? await this.tests(list, came) : [];
    } catch (e) {
      this.failed(ours`a test for ${list[0].file}`, e);
    }
    const out = [];
    for (const [i, q] of list.entries()) {
      const t = tests.find((x) => x.n === i + 1);
      const test = Object.fromEntries(["owner", "other", "run"].filter((k) => t?.owner && t.run && t[k]).map((k) => [k, { test: runnable(t[k]), written: t[k] }]));
      // (asked of an answer of its own: the same request once more)
      if (test.run && t.given) test.given = { test: { ...test.run.test, must: ours("it was given"), holds: t.given }, written: { given: t.given } };
      // Somebody signed in and then did something: without that last step, what it brought must not be there.
      const did = test.given?.test.before ?? [], last = did.at(-1);
      if (last && did.slice(0, -1).some((r) => (r.as ?? "") === (last.as ?? ""))) test.idle = { test: { ...test.given.test, before: did.slice(0, -1), must: ours("it was so already") }, written: { without: ours("the last request before run") } };
      const keys = Object.keys(test);
      // (one at a time: each is sent to a project that nobody has changed anything on)
      for (const k of keys) [test[k]] = await this.prove([test[k]]);
      // (a copy that nothing may be sent to: that is what came of it, not a test that failed)
      const said = keys.length ? decided(test) : null, held = said?.says === "open" && Object.values(test).find((x) => x.refused)?.untested;
      if (held) this.heldBack = [held, (this.heldBack?.[1] ?? 0) + 1];
      out.push({ ...q, ...(held ? { says: "open", why: held } : said ?? { says: "open", why: t?.untested || (this.prove ? ours("no test was written") : ours("nothing here can run the project")) }), test });
    }
    return out;
  }

  /** Triage a report in place. onlyIds: only these findings and questions. */
  /**
   * Texts that are used as a secret, whatever they are called and whatever they look like: a reader is asked by the place
   * alone, without the text. In a change only those on lines it wrote. What it takes for one is a suspicion like any other.
   */
  async secrets(report) {
    project(this.root);
    const diff = this.base ? git(this.root, ["diff", "--no-color", "-U0", this.base]) : null, wrote = new Map();
    let file = null;
    for (const l of diff?.split("\n") ?? []) {
      if (l.startsWith("+++ ")) file = l === "+++ /dev/null" ? null : l.slice(6);
      const at = file && /^@@ -\S+ \+(\d+)(?:,(\d+))? /.exec(l);
      if (at) wrote.set(file, [...(wrote.get(file) ?? []), [Number(at[1]), Number(at[1]) + Number(at[2] ?? 1)]]);
    }
    const files = (diff === null ? (git(this.root, ["ls-files", "-z"], { allowFail: true })?.split("\0") ?? fs.readdirSync(this.root, { recursive: true }).map((x) => x.replaceAll("\\", "/")).filter((x) => !/(^|\/)(node_modules|\.git)\//.test(x))).filter(Boolean) : [...wrote.keys()])
      .map((name) => ({ path: name, content: readText(path.join(this.root, name)) })).filter((f) => f.content !== null);
    const long = files.filter((f) => f.content === undefined).map((f) => f.path);
    let unsure = 0;
    // one secret is one thing to change, wherever it stands: it is told where the code uses it, the other places under it
    const had = new Set(report.findings.filter((f) => f.kind === "secret" || /^hardcoded-/.test(f.rule)).map((f) => `${f.file}:${f.line}`)), found = new Map();
    // (some at a time, so that what is over the budget is not asked about)
    let read = 0;
    for (let i = 0; i < files.length && !this.spent; i += 40) {
      const some = files.slice(i, i + 40).filter((f) => f.content !== undefined);
      await ready(some, async (text) => ({ json: await this.ask("texts", QUESTION, text, SCHEMA) }));
      read += some.length;
      for (const f of some) for (const s of secretsIn(f.path, f.content)) {
        if (diff !== null && !wrote.get(f.path).some(([from, to]) => s.line >= from && s.line < to)) continue;
        if (s.says === "unsure") { unsure++; continue; }
        found.set(s.value, [...(found.get(s.value) ?? []), { ...s, file: f.path, text: f.content.split("\n")[s.line - 1] }]);
      }
    }
    const out = [];
    for (const [value, places] of found) {
      if (places.some((p) => had.has(`${p.file}:${p.line}`))) continue;
      // (in the code before a comment or a page that speaks of it)
      const [first, ...others] = places.sort((x, y) => x.prose - y.prose);
      const also = [...new Set(others.map((p) => `${p.file}:${p.line}`))].filter((p) => p !== `${first.file}:${first.line}`);
      out.push({
        id: createHash("sha256").update(`secret\n${first.file}\n${value}`).digest("hex").slice(0, 16), rule: "hardcoded-secret", cwe: 798, kind: "secret", title: ours("A secret is written in the code"), severity: first.says === "real" ? "medium" : "low", confidence: "suspected", risk: 0,
        file: first.file, line: first.line, column: first.column, end_line: first.line, snippet: hide(first.text.replaceAll(value, "[a secret]").trim()).slice(0, 200),
        message: ours`A text of ${own(value.length)} characters is written here and used as this: ${first.is || own("a secret")}. That is judged by its place, nobody was shown it.${first.says === "example" ? own(" It looks made up for a test or a document.") : ""}${also.length ? ours` The same text stands in ${together(also.map((p) => { const at = p.lastIndexOf(":"); return ours`${p.slice(0, at)}:${own(p.slice(at + 1))}`; }), ", ")}.` : ""}`,
        attack: ours("Anyone who can read the repository, a copy of it or what is built from it can use it."), fix: ours("Take it out of the code: read it from the environment or a secret store, and change it, as it is in the history."), source: null, trace: [], context: [],
      });
    }
    // (what the engine says of itself, without an AI)
    report.notes.splice(0, Infinity, ...report.notes.filter((n) => !n.startsWith("secrets: ")));
    report.notes.push(ours`secrets: ${own(read)} of ${own(files.length)} files read for texts that are used as one; ${own(out.length)} found${unsure ? ours`; of ${own(unsure)} more texts nobody could tell` : ""}${long.length ? ours`; not read, longer than ${own(LONGEST / 1000)} KB: ${long.join(", ")}` : ""}`);
    return out;
  }

  async run(report, { onlyIds = null } = {}) {
    const mine = (x) => !onlyIds || onlyIds.includes(x.id);
    const notes = report.notes, dismissed = [...(report.dismissed || [])], questions = [];
    if (!onlyIds) try { report.findings.push(...await this.secrets(report)); } catch (e) { this.failed(ours("texts that are secrets"), e); notes.push(ours("secrets: nobody said which texts of the code are one; only published key formats are looked for")); }

    // Dependencies are facts, and so is a key of a known format: nothing to settle, and such a key is not sent anywhere.
    const open = report.findings.filter((f) => mine(f) && (f.kind === "code" || (f.kind === "secret" && f.confidence === "suspected")));
    const settled = await this.settled(open);
    report.findings = report.findings.filter((f) => !open.includes(f));
    for (const { reading: r, ...f } of settled) {
      if (!r) { report.findings.push(f); continue; }
      if (r.told) continue; // (it stands under the first one that tells of the same mistake)
      const verdict = { breaks: "true_positive", less: "true_positive", open: "uncertain" }[r.says] ?? "false_positive";
      const x = { ...f, severity: r.severity, message: together([f.message, r.why, r.ran, r.also && ours`The same mistake: ${together(r.also, ", ")}.`].filter(Boolean), " "), ...(r.proof?.verdict === "broken" ? { confidence: "verified" } : {}), ...(r.change ? { fix: r.change } : {}), ai: { verdict, reason: r.why, walk: r.walk, who: r.who, when: r.when, ...(r.also ? { also: r.also } : {}), ...(r.stopped ? { stopped_by: r.stopped } : {}) } };
      (r.says === "breaks" ? report.findings : r.says === "less" ? (report.hardening ||= []) : r.says === "open" ? questions : dismissed).push(x);
    }
    const n = (says) => settled.filter((f) => f.reading?.says === says && !f.reading.told).length, again = settled.filter((f) => f.reading?.told).length, left = settled.filter((f) => !f.reading).length;
    if (open.length) notes.push(ours`findings: ${own(open.length - left)} of ${own(open.length)} followed through the code: ${own(n("breaks"))} do harm, ${own(n("less"))} are advice, ${own(n("cleared") + n("noise"))} dropped, ${own(n("open"))} not settled${again ? ours`, ${own(again)} tell of one of these again and stand under it` : ""}${left ? ours`; ${own(left)} nobody answered for, left as the engine told them` : ""}`);

    // Who may use each handler, and on whose record? The reader names what looks wrong, a run on a copy decides; what
    // could not be run stays a question for a person, with why; a page nobody answered is said so.
    const all = pages((report.questions || []).filter(mine));
    const named = [];
    let unanswered = 0;
    await each(all, this.concurrency, async (page) => {
      let v = null;
      try {
        v = await this.answer(page);
      } catch (e) {
        this.failed(ours`access of ${page[0].file}`, e);
      }
      if (v) named.push(...v);
      else unanswered += page.length;
    });
    const asked = all.reduce((k, p) => k + p.length, 0);
    const tried = await this.settle(named);
    const says = (what) => tried.filter((q) => q.says === what).map(({ says: _, test: _t, why, ...q }) => ({ ...q, ai: { ...q.ai, run: why }, message: ours`${q.message} ${what === "open" ? own("Not settled by a run") : own("Tried")}: ${why}.`, ...(what === "breaks" ? { confidence: "verified" } : {}) }));
    const [shown, cleared, unsure] = ["breaks", "cleared", "open"].map(says);
    if (asked) notes.push(ours`access: ${own(asked - unanswered)} of ${own(asked)} request handlers read for who may call them; ${own(named.length)} looked wrong: ${own(shown.length)} shown on a running copy, ${own(cleared.length)} cleared by it, ${own(unsure.length)} to ask a person about`);
    if (this.heldBack) notes.push(ours`access: NOT TRIED: ${own(this.heldBack[1])} suspicion${this.heldBack[1] === 1 ? own(" was") : own("s were")} not tried on a running copy and could not be settled: ${this.heldBack[0]}`);
    report.findings.push(...shown);
    report.questions = [...questions, ...unsure.sort((a, b) => b.ai.confidence - a.ai.confidence)];
    report.dismissed = [...dismissed, ...cleared];

    const calls = this.ledger.calls, sum = (k) => calls.reduce((s, c) => s + (c[k] || 0), 0);
    report.cost = { ...report.cost, usd: Math.round(this.ledger.total * 1e6) / 1e6, model_calls: calls.length, input_tokens: sum("input") + sum("cache_read") + sum("cache_write"), output_tokens: sum("output") };
    if (this.spent) notes.push(ours`AI triage stopped at the $${this.maxUsd} budget (WRKR_AI_MAX_USD): what it did not get to is as the engine told it.`);
    return report;
  }

  close() {
    closeAgent();
  }
}
