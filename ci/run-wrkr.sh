#!/usr/bin/env bash
# The wrkr in CI: the one Action (action.yml) and the GitLab / Bitbucket / Azure / Gitea / Forgejo
# templates all run this. It runs `wrkr check`, puts the result on the pull request (one status
# "the wrkr", one summary, inline comments) and, with WRKR_UPLOAD=true, uploads it to the org's
# history. Settings: .wrkr.yml. Inputs (all optional) come as environment variables:
#   WRKR_CHECKS       space-separated checks (default: what .wrkr.yml turns on)
#   WRKR_PREVIEW_URL  preview URL for accessibility and agent readiness (and verify, the change only)
#   WRKR_VERIFY_START the command that runs the app, for verify (base and head; read by wrkr itself)
#   WRKR_AI_FLAG      auto | key | endpoint | credits | none
#   WRKR_UPLOAD       true: upload to the wrkr Cloud (needs WRKR_API_KEY)
#   WRKR_COMMENT      false: do not post on the pull request
#   WRKR_FAIL         false: never fail the build
#   WRKR_OUT          where wrkr-check.json and wrkr.sarif go (default wrkr-out)
#   WRKR_BIN          path of cli/wrkr.js (default: npx -y thewrkr)
#   WRKR_REPORT       address-rate: instead of checks, report the weekly share of the wrkr's comments
#                     authors addressed before merge (run it on a schedule; GitHub only)
set -u
if [ "${WRKR_REPORT:-}" = "address-rate" ]; then
  out="${WRKR_OUT:-wrkr-out}"
  if [ -n "${WRKR_BIN:-}" ]; then md=$(node "$WRKR_BIN" address-rate --weeks "${WRKR_WEEKS:-8}" --out "$out"); else md=$(npx -y thewrkr address-rate --weeks "${WRKR_WEEKS:-8}" --out "$out"); fi
  code=$?
  echo "$md"
  [ -n "${GITHUB_STEP_SUMMARY:-}" ] && echo "$md" >> "$GITHUB_STEP_SUMMARY"
  if [ -f "$out/wrkr-address-rate.json" ] && [ -n "${GITHUB_OUTPUT:-}" ]; then
    node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); require("fs").appendFileSync(process.env.GITHUB_OUTPUT, `address-rate=${r.total.rate ?? ""}\n`);' "$out/wrkr-address-rate.json"
  fi
  exit $code
fi
out="${WRKR_OUT:-wrkr-out}"
args=(check --out "$out")
[ -n "${WRKR_CHECKS:-}" ] && args+=(--checks "$(echo "$WRKR_CHECKS" | tr ' ' ',')")
[ -n "${WRKR_AI_FLAG:-}" ] && [ "${WRKR_AI_FLAG}" != "auto" ] && args+=(--ai "$WRKR_AI_FLAG")
[ "${WRKR_UPLOAD:-false}" = "true" ] && args+=(--upload)
[ "${WRKR_COMMENT:-true}" != "false" ] && args+=(--post)
if [ "${WRKR_UPLOAD:-false}" = "true" ] && [ -z "${WRKR_API_KEY:-}" ]; then
  echo "wrkr: upload is true but WRKR_API_KEY is empty; the results stay on this runner." >&2
fi
export CI=true
if [ -n "${WRKR_BIN:-}" ]; then node "$WRKR_BIN" "${args[@]}"; else npx -y thewrkr "${args[@]}"; fi
code=$?

if [ -f "$out/wrkr-check.json" ]; then
  node -e '
    const fs = require("fs");
    const r = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const problems = r.runs.reduce((s, x) => s + x.summary.findings, 0);
    const result = r.exit === 1 ? "failure" : r.exit === 2 ? "neutral" : "success";
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `result=${result}\nproblems=${problems}\n`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      const rows = r.runs.map((x) => `| ${x.check} | ${x.summary.status}${x.summary.note ? ": " + x.summary.note : ""} | ${x.summary.findings} | ${x.ai?.label ?? "no AI"} |`).join("\n");
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## the wrkr: ${result}\n\n| Check | Result | Problems | AI |\n|---|---|---|---|\n${rows}\n`);
    }
  ' "$out/wrkr-check.json"
fi

if [ "${WRKR_FAIL:-true}" = "false" ]; then exit 0; fi
# 1: a check in pr.block_on found a blocking problem. 2 with a result file: a check could not run
# ("the wrkr" is neutral, the build is not failed). 2 without one: the wrkr itself could not run.
if [ "$code" = "2" ] && [ -f "$out/wrkr-check.json" ]; then exit 0; fi
exit $code
