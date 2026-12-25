#!/usr/bin/env node
// The security engine as a program: `wrkr security` starts it (cli/mcp-tools.js), in a repository.
//   (no option)                          scan the current repo (no key needed)
//   --json --diff - < x.diff             only what the diff adds or touches, as wrkr.report/v1
//   --json --base origin/main --sarif out.sarif
//   --json --pr 12                       only what pull request 12 changes (gh or GITHUB_TOKEN)
//   --ai                                 + AI triage with your own ANTHROPIC_API_KEY
//   --agent claude                       + AI triage on your own coding agent over ACP (no key; also codex, gemini, copilot, opencode)
//   explain --report r.json --id <finding id>
// Every other flag goes to the engine binary, prebuilt for this platform (no Rust needed).

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findBinary, notFoundMessage } from "../lib/binary.mjs";
import { askStarter } from "../../reading/starter.js";
import { failed, opened, ours, own, sealed } from "../../secrets/index.js";
import { applyAiPolicy, allows, requireAllowed } from "../../review/src/model/ai-policy.js";

function take(args, flag, hasValue) {
  const i = args.indexOf(flag);
  if (i < 0) return hasValue ? undefined : false;
  const v = hasValue ? args[i + 1] : true;
  args.splice(i, hasValue ? 2 : 1);
  return v;
}

/** For people as a line, for the program that called us as a report too. */
function stop(why) {
  console.error(why);
  if (process.env.WRKR_OURS) fs.writeSync(1, `${JSON.stringify(failed("security", why))}\n`);
  process.exit(2);
}

function engine() {
  const found = findBinary();
  if (!found) {
    stop(notFoundMessage());
  }
  return found.bin;
}

/** @param ours what it writes is read by us: with the places of its own sentences in it (engine/secrets/said.js) */
const run = (bin, args, stdio, ours = false) => spawnSync(bin, args, { stdio, env: ours ? OURS : process.env, windowsHide: true });
const OURS = { ...process.env, WRKR_OURS: "1" };

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === "security") args.shift();

  if (args[0] === "explain" || args[0] === "fix") {
    args.shift();
    const reportPath = take(args, "--report", true);
    const id = take(args, "--id", true);
    if (!reportPath || !id) {
      console.error("usage: thewrkr-security explain --report report.json --id <finding id>");
      process.exit(2);
    }
    const report = readNative(engine(), reportPath);
    const bare = id.replace(/^security:/, "");
    const f = [...report.findings, ...(report.dismissed || [])].find((x) => x.id === bare);
    if (!f) {
      stop(ours`no finding with id ${id}`);
    }
    useAgent(take(args, "--agent", true));
    const { Triage } = await import("../lib/triage.mjs");
    const t = new Triage({ root: report.root, log: (m) => console.error(m) });
    try {
      const [{ reading }] = await t.settled([f]);
      console.log(JSON.stringify({ finding: f, reading: reading ?? null, cost: t.ledger.summary() }, null, 2));
    } finally {
      t.close();
    }
    return;
  }

  const bin = engine();
  const agentName = take(args, "--agent", true);
  const ai = take(args, "--ai", false) || !!agentName;
  // The AI policy (.wrkr.yml ai.allow, passed by the wrkr CLI): triage never runs on a
  // source it rules out, and never falls back to one on its own.
  if (ai) {
    try {
      useAgent(agentName);
      applyAiPolicy(process.env);
    } catch (e) {
      stop(ours`wrkr security: ${e.message}`);
    }
  }
  if (!ai) {
    const r = run(bin, args, "inherit");
    if (r.error) {
      stop(ours`wrkr security: cannot start ${bin}: ${r.error.message}`);
    }
    process.exit(r.status ?? 2);
  }

  // --ai: scan to the engine's own JSON, triage, then render in the requested format
  const fmt = take(args, "--format", true) || take(args, "-f", true) || (take(args, "--json", false) ? "json" : "text");
  const output = take(args, "--output", true) || take(args, "-o", true);
  const sarif = take(args, "--sarif", true);
  const failOn = take(args, "--fail-on", true);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wrkr-"));
  const raw = path.join(tmp, "report.json");
  const scan = run(bin, [...args, "--format", "native", "--output", raw], ["inherit", "inherit", "inherit"], true);
  if (scan.status !== 0 && scan.status !== 1) process.exit(scan.status ?? 2);
  const report = opened(JSON.parse(fs.readFileSync(raw, "utf8")));
  report.target = report.target || {};

  const { aiSource } = await import("../../review/src/model/llm.js");
  const source = aiSource();
  if (source.mode === "none") {
    const why = process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN ? "your AI policy does not allow that key" : "no ANTHROPIC_API_KEY set";
    report.notes.push(ours`--ai: ${own(why)}; showing static results only.`);
    console.error(ours`--ai: ${own(why)}; showing static results only.`);
  } else {
    const { Triage } = await import("../lib/triage.mjs");
    console.error(`AI triage: ${source.text}`);
    const t = new Triage({ root: report.root, log: (m) => console.error(m), prove: askStarter(), base: report.target.base });
    try {
      await t.run(report);
    } finally {
      t.close();
    }
    report.target.ai_source = source.mode === "agent" ? "agent" : process.env.ANTHROPIC_BASE_URL ? "endpoint" : "key";
    if (source.id) report.target.ai_agent = source.id;
  }

  const triaged = path.join(tmp, "triaged.json");
  fs.writeFileSync(triaged, JSON.stringify(sealed(report, true), null, 2));
  const renderArgs = ["render", triaged, "--format", fmt];
  if (output) renderArgs.push("--output", output);
  const r = run(bin, renderArgs, "inherit");
  if (sarif) run(bin, ["render", triaged, "--format", "sarif", "--output", sarif], "inherit");
  if (r.status !== 0) process.exit(r.status ?? 2);
  const order = ["low", "medium", "high", "critical"];
  if (failOn && report.findings.some((f) => order.indexOf(f.severity) >= order.indexOf(failOn))) process.exit(1);
}

/** The agent named by --agent runs the AI, as WRKR_AGENT would. */
function useAgent(name) {
  if (!name) return;
  requireAllowed("agent", name);
  process.env.WRKR_AGENT = name;
}

/** A saved report in either schema, as the engine's own JSON (the engine converts). */
function readNative(bin, file) {
  const r = spawnSync(bin, ["render", file, "--format", "native"], { encoding: "utf8", env: OURS, maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) {
    stop(ours`cannot read report ${file}: ${(r.stderr || "").trim()}`);
  }
  return opened(JSON.parse(r.stdout));
}

main().catch((e) => {
  stop(ours`wrkr security: ${e.message}`);
}).finally(() => process.connected && process.disconnect()); // (else the open channel keeps this process alive)
