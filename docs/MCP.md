# The wrkr MCP server

`wrkr mcp` runs the wrkr as an MCP server over stdio (official `@modelcontextprotocol/sdk`), on your
computer. `wrkr mcp install claude` (or cursor, vscode, codex) writes it into your client's settings.
Code: [cli/mcp.js](../cli/mcp.js) (transport), [cli/mcp-tools.js](../cli/mcp-tools.js) (tools). Tests:
`node --test cli/mcp.test.mjs`.

## Tools

| Tool | Input | What it does |
|---|---|---|
| `check_change` | `path`, `base`, `pr`, `agent` | review and security on the current change: the one call for an agent loop |
| `review_change` | `path`, `base`, `pr`, `whole` (files as they are, not a change), `files`, `agent` | code review (engine/review). With no AI set up it returns the packed context, so the calling agent writes the review itself: first it gets questions instead of the code |
| `clear_texts` | `answers` | the calling agent's answers to those questions: which texts of the code may be shown to it, judged by their place, without seeing them. Then it makes its call again and gets the code; what it did not clear stays hidden. Without `answers`: the questions about what the last answer held back. A range over every number is not taken |
| `scan_security` | `path`, `diff`, `base`, `pr`, `files` | security (engine/security) |
| `verify_change` | `start` (command that runs the app) or `url`, `base`, `base_url`, `goal`, `path`, `agent`, `ai` | runs the change and its base side by side and reports the flows that broke |
| `check_accessibility` | `url` or `app` (folder with a built site), `pages`, `routes` | WCAG 2.2 failures, each with an id |
| `check_agent_readiness` | `url`, `pages[]` | can AI agents find, read and use the site |
| `list_findings`, `explain_finding`, `dismiss_finding` | `id` | act on a finding of the latest runs |
| `fix_finding` | `id`, `path`, `apply`, `use_model` | a fix for one finding |
| `fix` | `id` or `report`, `path`, `agent`, `apply`, `deliver`, `deps` | review and security fixes, proven on a copy |
| `background_runs` | `action`, `id`, `checks`, `scope`, `only`, `url` | start, follow, stop and resume long checks |

Every result is two text blocks: a plain-words summary (counts, the top findings with their ids),
then the JSON. Errors are `isError: true` and say what to do. Defaults come from `.wrkr.yml`.

**Texts of the project** in any answer (a line of code, a message of a tool, an error) are hidden until somebody said that they
are no secret: `[a hidden text of 13 characters]`. The answer says how many there are. The caller can clear them with
`clear_texts`; that counts for this caller until the server stops, for nobody else, and is not written down. What the wrkr says
itself is shown. A name of the project and a word the caller sent first are shown too, also where one of them is a secret that
nobody knows of. What the caller reads with its own tools does not pass here.

**Resources:** `wrkr://runs/latest` (the latest run of each check, `wrkr.report/v1`, from
`.wrkr/runs/`), `wrkr://config` (the effective `.wrkr.yml` with defaults and any problems in it), and
`wrkr://report/<area>` for the latest report of one check. The full accessibility report (HTML, JSON,
SARIF) is in `.wrkr/accessibility/`; its memory between runs in `.wrkr/memory/`.

**Finding ids:** accessibility, the finding's fingerprint (its first 12 characters are enough);
agent readiness, `agent:<check id>`; review and security, the engine's `id`.

**stdout** is the protocol: in `wrkr mcp`, `console.log` goes to stderr, and the engine logs to stderr.

## What the review and security engines print

Both ship inside the `thewrkr` package and are started as child processes on the same Node, without a
shell: `engine/review/bin/wrkr-review.js` and `engine/security/bin/thewrkr-security.mjs`, with
`--json --path <repo dir> [--base <ref>] [--pr <number|url>] [--diff -]`.

- `--base`: compare the working tree (committed and uncommitted changes) with this ref.
- `--pr`: that pull request instead of local changes (fetched with your git; `gh` or `GITHUB_TOKEN`).
- `--diff -`: security only: the unified diff to scan is on **stdin**.

### Output (stdout, one JSON document)

```jsonc
{
  "schema": "wrkr.report/v1", "check": "review",   // or "security"
  "tool": { "name": "wrkr-review", "version": "0.1.0" },
  "target": { "path": "/abs/repo", "base": "origin/main", "head": "<sha>", "pr": null },
  "summary": { "findings": 2, "bySeverity": { "high": 1, "low": 1 } },
  "findings": [
    {
      "id": "review:3f9a1c2b",            // required; stable for the same code, unique in the report
      "severity": "high",                  // required: critical | high | medium | low | info
      "title": "Query built from request input",   // required, one line
      "message": "req.query.q reaches db.raw() unescaped.",   // plain words, may be several lines
      "file": "src/db.js", "line": 12, "endLine": 14,   // repo-relative, 1-based; optional for repo-wide findings
      "rule": "sql-injection",             // optional
      "category": "correctness",           // optional (review: correctness | security | performance | maintainability | convention)
      "cwe": "CWE-89",                     // optional, security
      "evidence": "db.raw(`select * from t where x = ${q}`)",   // optional
      "fix": {                             // optional
        "description": "Pass q as a bound parameter.",
        "patch": "--- a/src/db.js\n+++ b/src/db.js\n@@ ... @@\n..."   // unified diff, applies with `git apply` at the repo root
      }
    }
  ]
}
```

- Exit code **0** when the run completed (findings or not); **1** is also accepted when the JSON is
  valid (a `--fail-on` style exit); anything else, or stdout that is not this JSON, is reported to
  the agent as an error with the first 800 characters of stderr.
- Progress and logs go to **stderr** only.
- Security: `details.unchecked` lists dependencies that were found but not checked for known
  vulnerabilities, each `{file, ecosystem, reason, packages[]}`; `scan_security` and `check_change` say them.
- The MCP server shows the top 15 by severity in the summary, keeps the whole report as
  `wrkr://report/<area>`, and finds `id`s there for `explain_finding` / `fix_finding`.
