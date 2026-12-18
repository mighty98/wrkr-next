# the wrkr review

AI code review on every pull request. Open source, runs with your own AI key; wrkr Cloud is the hosted, cheaper option.

What a review gives you:

- **Line by line, with the real context.** Every changed hunk is read inside its whole function, next to its old signature, its callers, the definitions it calls and the tests that cover it. The context comes from a symbol graph (tree-sitter, cached by git blob id), not from the diff alone.
- **Languages.** Python, JavaScript/TypeScript, Go, Java, Kotlin, Ruby, Rust, PHP, C#, F#, Swift, Scala, C/C++, Objective-C, Dart, Lua, Elixir, Zig, Haskell, R, Perl, shell; Vue, Svelte and HTML (their scripts and templates), CSS; and config: Terraform/HCL, Dockerfile, YAML (Kubernetes, GitHub Actions) and SQL. Every one has symbols in the graph; any other text file is still read and reviewed.
- **Few findings, each one specific.** Every finding gives the line, a plain-words reason, the input or event sequence that breaks it, a confidence score and, when the fix is local, a committable suggestion. Style and taste comments are never posted.
- **Verified or suspected.** `verified` means static analysis or a run proved it, for example an import of a name that does not exist or a removed function that is still called. `checked` means it survived a second, skeptical reviewer. `suspected` means it is plausible but depends on code the reviewer could not see.
- **Blast radius.** Which changed functions are interfaces and which are only bodies, the call sites outside the PR, the routes and tests in reach, and files that usually change together but were left out.
- **Bloat, separate from bugs.** Dead code, duplicated blocks, pass-through wrappers, over-long functions, unused new dependencies and AI-slop patterns (debug prints, swallowed errors, switched-off type checks, commented-out code).
- **Exact cost.** Every review reports its tokens and its dollar cost.

## Quick start

```bash
npx @thewrkr/review --agent claude  # no key: Claude Code on your computer runs the AI (also codex, gemini, copilot)
npx @thewrkr/review setup           # choose once who runs the AI: your agent, your key, thewrkr Cloud, or none
export ANTHROPIC_API_KEY=...      # or your own key (BYOK)
npx @thewrkr/review               # review this branch against main, uncommitted changes included
npx @thewrkr/review --no-llm      # free: blast radius, checked facts and bloat only, no key needed
npx @thewrkr/review --pr 123      # fetch PR 123 from origin and review it
```

## GitHub Action

```yaml
# .github/workflows/wrkr-review.yml
name: wrkr review
on:
  pull_request:
  pull_request_review_comment:
    types: [created]
  issue_comment:
    types: [created]
permissions:
  contents: read
  pull-requests: write
  checks: write
jobs:
  review:
    if: github.event_name == 'pull_request' || contains(github.event.comment.body, '@wrkr')
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: thewrkr/wrkr@main
        with:
          anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}   # or wrkr_api_key: ${{ secrets.WRKR_API_KEY }}
          fail_on: none                                          # or critical | high | medium | low
```

How the Action behaves in a pull request:

- Findings are posted as one review, with inline comments and `suggestion` blocks you can commit.
- One summary comment holds the headline, the blast radius, the bloat notes and the cost. It is updated on every run, never duplicated.
- A `wrkr review` check run carries annotations. It fails only if `fail_on` says so.
- On each push, only the lines changed since the last reviewed commit are reviewed. A finding that was already posted is not posted again.
- Reply `@wrkr explain` (or ask a question) under a finding for an in-thread answer. Reply `@wrkr dismiss <reason>` to silence that finding on the PR. Comment `@wrkr review` on the PR to run a full review again.
- The run writes `wrkr-review.json` (wrkr-review/1) and `wrkr-review.sarif`. Upload the SARIF with `github/codeql-action/upload-sarif` if you want code-scanning alerts.

## GitLab, Bitbucket, Azure DevOps, Gitea, Forgejo

`npx -y @thewrkr/review pr` does the same on every other major git host: one summary comment updated in place, line comments with fixes in the host's own suggestion form where it has one, and a pass/fail status. Templates are in [ci/](ci/). There is one short page per host in [docs/git-hosts](docs/git-hosts/README.md), along with a table of what each host supports.

## Config (optional): `.wrkr.yml`

```yaml
review:
  min_confidence: 0.4      # hide findings below this
  min_severity: low
  fail_on: none
  ignore: ["**/*.snap", "migrations/**"]
  rules:                    # team rules; violations are reported as findings
    - All SQL goes through db/query.ts
  effort: high              # deep reviewer effort
  bloat: true
  skeptic: true             # second-pass refutation
  lens: false               # extra pass: data flow, error paths, concurrency, caller contracts (+35% cost)
  checker: fresh            # fresh: independent check in its own session; turn: skeptic in the same conversation
  ensemble: 3               # independent deep passes; findings 2+ agree on are kept, the rest go to the checker (1 = single pass, ~1/3 the cost)
  hints: true               # static hints (security engine, ruff, oxlint, when installed) for the model to confirm
  learnings_mode: retrieve  # dismissed-finding learnings per unit (retrieve) or all in the overview (all)
  learnings_filter: true    # drop findings similar to ones the team dismissed
  verify:                   # same as --verify: prove high/critical findings by running a repro (needs Docker)
    timeoutSec: 120         # per test run
    # command: "npx vitest run {file}"   # detected from the repo when left out
    # image: "node:22-bookworm"           # the sandbox image; install: and setup: override the steps
```

## As a library

```js
const { review } = require('@thewrkr/review');          // or: import { review } from '@thewrkr/review'
const report = await review({ diff, ai: 'agent:claude' }); // a wrkr.report/v1 report
```

- `diff`: a unified diff. Alone, the review sees only what the diff shows. With `root` (a git checkout
  the diff applies to), it sees the whole repository; the checkout's files, index and branches are never changed.
  `review({ root, base })` reviews a branch like the CLI does.
- `ai`: `'auto'` (default: what the environment sets up), `'none'`, `'agent:claude'` (or codex, gemini,
  copilot: your coding agent over ACP, no key), `{ key, endpoint }` (your Anthropic key or an
  Anthropic-compatible endpoint), `{ agentCmd }` (any ACP agent). Credits run in the wrkr Cloud (`POST /v1/reviews`).
- `format: 'raw'` returns the engine's own `wrkr-review/1` object instead. `validateReport(x)` checks any
  value against [the schema](schema/wrkr-report-v1.json) and lists what is wrong.

## For agents: CLI JSON and MCP

This is also the contract the wrkr engine (`thewrkr review`, the `wrkr mcp` tool `review_changes`) reads: it calls `wrkr-review --json --path <dir> [--base <ref>] [--pr <n>]`, or this package's `bin/wrkr-review.js` on its own Node when the package is installed next to it. `id` is stable for the same code (`review:` + fingerprint); `ref` (F1, F2...) is the short label in this report.

`wrkr-review --json` prints one `wrkr.report/v1` report (the envelope every check of the wrkr prints; `check: "review"`, findings keep the fields below). `--legacy-json` prints the older `wrkr-review/1` object shown here. Logs go to stderr. Exit codes: 0 = ok, 1 = the `--fail-on` gate tripped, 2 = error. On an error with `--json`, stdout is `{"schema":"wrkr.report/v1","check":"review","error":"..."}`.

```jsonc
{
  "schema": "wrkr-review/1",
  "tool": { "name": "wrkr-review", "version": "0.1.0" },
  "repo": "/path", "base": "<sha>", "head": "<sha>|WORKTREE",
  "target": { "path": "/path", "base": "<sha>", "head": "<sha>", "pr": null },
  "mode": "llm|static|cloud",
  "summary": { "headline": "...", "walkthrough": [{ "files": [], "summary": "" }], "files_reviewed": 3, "units": [], "findings": 1, "bySeverity": { "high": 1 } },
  "findings": [{
    "id": "review:3f9a1c2b", "ref": "F1", "file": "src/a.py", "line": 42, "end_line": null, "endLine": null, "in_diff": true,
    "severity": "critical|high|medium|low",
    "category": "bug|security|concurrency|data|api|error-handling|performance|test|text",
    "title": "...", "why": "...", "scenario": "the failing input or sequence", "message": "why + scenario",
    "confidence": 0.85, "status": "verified|checked|suspected", "source": "graph|deep|light",
    "evidence": ["src/b.py:10"],
    "suggestion": { "start_line": 40, "end_line": 43, "original": "...", "replacement": "..." } | null,
    "fix": { "description": "...", "patch": "unified diff; git apply at the repo root" },   // when there is a suggestion
    "fingerprint": "16 hex chars, stable across runs"
  }],
  "bloat": [{ "id": "B1", "kind": "dead-code|duplicate|needless-abstraction|long-function|unused-dependency|slop", "file": "", "line": 1, "message": "", "why": "" }],
  "blast_radius": {
    "changed_symbols": [{ "name": "", "file": "", "line": 1, "kind": "function|method|type", "change": "added|body|signature|removed" }],
    "callers": [{ "symbol": "", "file": "", "line": 1, "caller": "", "in_pr": false, "test": false }],
    "second_hop": [], "affected_files": [], "untouched_callers": 0, "tests": [], "routes": [{ "file": "", "line": 1, "route": "/x" }],
    "cochange_missing": [{ "file": "", "with": "", "count": 3 }]
  },
  "cost": { "total_usd": 0.21, "tokens": { "input": 0, "output": 0, "cache_read": 0, "cache_write": 0 }, "calls": [{ "stage": "deep-review|skeptic|triage|light-review", "model": "", "usd": 0 }] }
}
```

Other commands, all with `--json`:

| Command | What it does |
|---|---|
| `wrkr-review context` | The reviewer instructions, the packed context and the output schema, so an agent can review with its own model. Needs no key. |
| `wrkr-review explain <result.json> <id> [--question "..."]` | Explains one finding |
| `wrkr-review apply <result.json> <id>` | Applies a finding's suggested fix. It refuses if the lines have changed since the review. |
| `wrkr-review mcp` | MCP server over stdio. Tools: `review_diff`, `review_pr`, `review_context`, `explain_finding`, `apply_fix`. |

```jsonc
// Claude Code / Cursor MCP config
{ "mcpServers": { "wrkr-review": { "command": "npx", "args": ["-y", "@thewrkr/review", "mcp"] } } }
```

## Keys and where the code goes

- `--agent <claude|codex|gemini|copilot>` or `WRKR_AGENT`: no key. thewrkr starts your own coding agent over the [Agent Client Protocol](https://agentclientprotocol.com) and asks it for the review; your agent's plan pays and the code goes only where your agent already sends it. The agent may read files in the repo; every request to edit a file or run a command is refused. Any other ACP agent works with `WRKR_AGENT_CMD="my-agent --acp"`. The first run of Claude Code or Codex downloads its small ACP adapter with npx. Quality follows your agent's model, so our published benchmark numbers apply to the key and Cloud modes.
- `ANTHROPIC_API_KEY`: BYOK. Model calls go straight from your machine or CI to Anthropic.
- `WRKR_API_KEY`: wrkr Cloud. The graph work and the context packing still run locally. Only the packed context (the changed functions and their neighbours) is sent, never the whole repo. Results are kept for history in the wrkr dashboard.
- None of these: `--no-llm` runs the free static pass, or `context` hands the work to your agent's model. In MCP, `review_diff` and `review_pr` do this by themselves when no AI is set up: the agent that called the tool writes the review.
- Your choice from `setup` is saved for you (`~/.config/thewrkr/settings.json`), never in the repo. Flags and environment variables win over it.

## How it works (and what it costs)

1. **Graph (free).** The tool parses the diff and extracts symbols from the files it needs, caching them by git blob id. It classifies each changed symbol as added, body, signature or removed. It then finds callers by word search plus enclosing-symbol resolution, with a second hop for interface changes, and finds co-change from git history, related tests and routes.
2. **Checked facts (free).** It flags imports of names the target module does not define, and removed symbols that are still referenced and not defined elsewhere. Both are reported as `verified`.
3. **Triage (cheap model, large PRs only).** It routes each file to a deep review, a light review, or no review.
4. **Deep review (`claude-opus-5-5`).** The model reviews each unit of at most about 18k diff tokens, with at most about 24k tokens of context packed in priority order.
5. **Skeptic turn.** The same model runs on the same cached prefix, so the second pass is mostly cache reads. It tries to disprove each finding and keeps only the ones that survive.
6. **Execution verify (opt-in: `--verify`).** For each high or critical finding, the model also writes a repro test. The base and the head are each built into a container image (dependencies installed during the build), and the test runs in a fresh container with no network, no capabilities and bounded memory, CPU and processes. It never runs on your machine directly; without Docker (`WRKR_DOCKER` picks the command) nothing runs. A finding becomes `verified` only when the test fails with an assertion on the head and passes on the base. If it passes on the head, the finding is dropped. If it fails on both, or cannot run on the base (for example because the code is new), the finding keeps its confidence and says why (`verification.verdict`: `pre-existing` or `inconclusive`). A container keeps the PR's code away from your files, network and credentials, but it is not a VM: run code you do not trust in the wrkr cloud.
7. **Ranking.** Findings are anchored to diff lines, deduplicated, ranked, and filtered by confidence.

Model defaults: deep `claude-opus-5-5`, triage and light review `claude-haiku-5-5`. You can override them with `--model`, `--triage-model`, `WRKR_DEEP_MODEL` and `WRKR_TRIAGE_MODEL`.

Benchmark results and cost per review are in `bench/RESULTS.md`.
