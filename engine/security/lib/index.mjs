// @thewrkr/security as a library: run the engine, get a wrkr.report/v1 report.
//
//   import { scan } from "@thewrkr/security";
//   const report = await scan({ path: ".", diff: unifiedDiffText });   // or base: "origin/main", pr: 12
//
// Exit 0/1 of the engine both mean "ran" (1 = --fail-on hit); anything else throws.

import { spawn } from "node:child_process";
import { findBinary, notFoundMessage } from "./binary.mjs";
import { assertReport } from "../../review/src/report.js";

export { findBinary } from "./binary.mjs";
export { validateReport, assertReport, reportSchema, REPORT_SCHEMA_ID } from "../../review/src/report.js";

export function scan({ path = ".", base, diff, pr, offline, args = [], env } = {}) {
  const found = findBinary();
  if (!found) return Promise.reject(new Error(notFoundMessage()));
  const argv = ["--json", "--path", path, ...(base ? ["--base", base] : []), ...(pr ? ["--pr", String(pr)] : []), ...(typeof diff === "string" ? ["--diff", "-"] : []), ...(offline ? ["--offline"] : []), ...args];
  return new Promise((resolve, reject) => {
    const p = spawn(found.bin, argv, { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => {
      if (code !== 0 && code !== 1) return reject(new Error(`wrkr-security exited ${code}: ${err.trim().slice(0, 800)}`));
      try {
        resolve(assertReport(JSON.parse(out)));
      } catch (e) {
        reject(new Error(`wrkr-security did not print a wrkr.report/v1 report: ${e.message}`));
      }
    });
    p.stdin.end(typeof diff === "string" ? diff : "");
  });
}
