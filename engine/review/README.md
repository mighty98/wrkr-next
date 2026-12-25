# the wrkr review

The engine behind `wrkr review`. It is part of the `thewrkr` package, not a program of its own: people run `wrkr review`. It runs on your computer, with your own coding agent or key.

What a review gives you:

- **Every case, not only the ones that stand out.** A reader goes through each changed function and writes down what should come out in every case, then what does. Another puts the parts of the change together. A third follows each suspicion through the real code before anybody sees it.
- **Languages.** Python, JavaScript/TypeScript, Go, Java, Kotlin, Ruby, Rust, PHP, C#, F#, Swift, Scala, C/C++, Objective-C, Dart, Lua, Elixir, Zig, Haskell, R, Perl, shell; Vue, Svelte and HTML (their scripts and templates), CSS; and config: Terraform/HCL, Dockerfile, YAML (Kubernetes, GitHub Actions) and SQL. The code graph reads JavaScript/TypeScript (also in Vue and Svelte), Python, Go, Java, Kotlin, Ruby, Rust, PHP, C#, Swift and C/C++: there a reader also sees who calls the changed code and what it calls. In every other text file (YAML, SQL, shell, JSON) a reader sees the whole file when it is short, else the block the change is in and what that stands under, the files of the project it names, and where the file is named itself.
- **Three kinds, sorted by what happens to somebody.** *Breaks*: somebody gets a wrong result, loses something, or a hole opens. *Less important*: nothing breaks today, but somebody will pay for it and the author would change it. *Noise*: nobody would do anything about it; you never see it.
- **A test for each finding.** Every finding says how to get there and what must be true, in words and, where possible, as a test that `wrkr verify` can run on the code before and after the change.
- **Verified or checked.** `verified` means the code graph proves it, for example a removed function that is still called, or a test ran. `checked` means it was followed through the code to the line where it goes wrong.
- **Blast radius.** Which changed functions are interfaces and which are only bodies, the call sites outside the PR, the routes and tests in reach, and files that usually change together but were left out.
- **Exact cost.** Every review reports its tokens and its dollar cost.

## Quick start

```bash
npm i -g thewrkr
wrkr review --ai agent:claude   # no key: Claude Code on your computer runs the AI (also codex, gemini, copilot, opencode)
ANTHROPIC_API_KEY=... wrkr review --ai key
wrkr review --ai none           # no AI: what changed, for published key formats, eval, and calls and requests it breaks
wrkr review --pr 123            # fetch pull request 123 from origin and review it
```

## Config (optional): `.wrkr.yml`

```yaml
review:
  show: brief               # brief: what gives somebody a wrong result, and how many less important things there
                            # are | all: those too, on their lines
  min_severity: low
  fail_on: none
  ignore: ["**/*.snap", "migrations/**"]
  rules:                    # team rules; what breaks one is reported
    - All SQL goes through db/query.ts
  effort: medium            # how hard it thinks about each part
  concurrency: 12           # readers at the same time
  learnings_mode: retrieve  # dismissed-finding learnings per file (retrieve) or all of them for every part (all)
  learnings_filter: true    # drop findings similar to ones the team dismissed
```

## As a library

```js
import { review } from './src/index.js';
const report = await review({ diff, ai: 'agent:claude' }); // a wrkr.report/v1 report
```

- `diff`: a unified diff. Alone, the review sees only what the diff shows. With `root` (a git checkout
  the diff applies to), it sees the whole repository; the checkout's files, index and branches are never changed.
  `review({ root, base })` reviews a branch like the CLI does.
- `ai`: `'auto'` (default: what the environment sets up), `'none'`, `'agent:claude'` (or codex, gemini,
  copilot: your coding agent over ACP, no key), `{ key, endpoint }` (your Anthropic key or an
  Anthropic-compatible endpoint), `{ agentCmd }` (any ACP agent).
- `format: 'raw'` returns the engine's own `wrkr-review/1` object instead. `validateReport(x)` checks any
  value against [the schema](schema/wrkr-report-v1.json) and lists what is wrong.

## JSON

`wrkr review` and the `wrkr mcp` tool `review_change` call `bin/wrkr-review.js --json --path <dir> [--base <ref>] [--pr <n>]`. `id` is stable for the same code (`review:` + fingerprint); `ref` (F1, F2...) is the short label in this report.

It prints one `wrkr.report/v1` report (the envelope every check of the wrkr prints; `check: "review"`, findings keep the fields below). `--legacy-json` prints the older `wrkr-review/1` object shown here. Logs go to stderr. Exit codes: 0 = ok, 1 = the `--fail-on` gate tripped, 2 = error. On an error with `--json`, stdout is `{"schema":"wrkr.report/v1","check":"review","error":"..."}`.

```jsonc
{
  "schema": "wrkr-review/1",
  "tool": { "name": "wrkr-review", "version": "0.1.0" },
  "repo": "/path", "base": "<sha>", "head": "<sha>|WORKTREE",
  "target": { "path": "/path", "base": "<sha>", "head": "<sha>", "pr": null },
  "mode": "llm|static",
  "summary": { "headline": "...", "walkthrough": [{ "files": [], "summary": "" }], "files_reviewed": 3, "units": [], "findings": 1, "less_important": 0, "bySeverity": { "high": 1 } },
  "findings": [{
    "id": "review:3f9a1c2b", "ref": "F1", "file": "src/a.py", "line": 42, "end_line": null, "endLine": null, "in_diff": true,
    "kind": "breaks|less", "severity": "critical|high|medium|low",
    "title": "...", "why": "...", "change": "what to correct", "scenario": "what to do, what must be true, what is", "message": "all three",
    "who": "who pays for it", "when": "at which moment", "also": [{ "file": "", "line": 1 }],
    "status": "verified|checked", "source": "graph|review", "evidence": ["src/b.py:10 what happens there"],
    "test": { "kind": "code|request|page", "must": "...", "holds": "..." } | null, "untested": "why there is none",   // engine/ARCHITECTURE.md
    "fingerprint": "16 hex chars, stable across runs"
  }],
  "blast_radius": {
    "changed_symbols": [{ "name": "", "file": "", "line": 1, "kind": "function|method|type", "change": "added|body|signature|removed" }],
    "callers": [{ "symbol": "", "file": "", "line": 1, "caller": "", "in_pr": false, "test": false }],
    "affected_files": [], "untouched_callers": 0, "tests": [], "routes": [{ "file": "", "line": 1, "route": "/x" }],
    "cochange_missing": [{ "file": "", "with": "", "count": 3 }]
  },
  "cost": { "total_usd": 0.21, "tokens": { "input": 0, "output": 0, "cache_read": 0, "cache_write": 0 }, "calls": [{ "stage": "read|join|settle|same|summary", "model": "", "usd": 0 }] }
}
```

Two more commands of the same program: `context --json` prints the instructions, the packed context and the
output schema, so an agent can review with its own model (no key needed); `ask --request <file.json>` answers a
question about the change (explain, fix, ask, describe).

## Keys and where the code goes

- `--ai agent:<claude|codex|gemini|copilot|opencode>`: no key. thewrkr starts your own coding agent over the [Agent Client Protocol](https://agentclientprotocol.com) and asks it for the review; your agent's plan pays and the code goes only where your agent already sends it. The agent may read files in the repo; every request to edit a file or run a command is refused. Any other ACP agent works with `WRKR_AGENT_CMD="my-agent --acp"`. The first run of Claude Code or Codex downloads its small ACP adapter with npx. Quality follows your agent's model, so our published benchmark numbers apply to a key.
- `ANTHROPIC_API_KEY`: your own key. Model calls go straight from your machine or CI to Anthropic.
- None of these: `--no-llm` runs the free static pass, or `context` hands the work to your agent's model. Over MCP this happens by itself when no AI is set up: the agent that called the tool writes the review.

## How it works (and what it costs)

1. **Graph (free).** The code graph (`engine/graph`) follows calls through imports and types, never by name alone. From it come the changed functions and types (added, body, signature or removed), who calls them, with a second hop for interface changes, the tests that take something from a changed file, and the routes the change reaches. Git history adds files that usually change together.
2. **Checked facts (free).** The graph proves imports of names a file does not have, removed functions that are still used, calls with arguments that cannot fit, methods that do not exist and functions written twice. They are reported as `verified`.
3. **Reading.** Each changed function is one part, with the class around it, what it calls and who calls it, taken from the code graph. One reader for each part looks up what the part does not show, then writes down what should come out in every case and what does; one more puts the parts together and looks at whether they agree with each other and with the code at the other end.
4. **Settling.** Each suspicion comes with a test in words. A reader who may look things up in the whole project (read any file, search, ask who uses something and where it is defined) walks that test through the code. What does not happen is dropped, whatever it would have cost; what does is sorted by who pays for it, when, and how one gets there: what people run into in ordinary use, or what a run showed, *breaks*; what only an odd case reaches is *less important*; where no way was found it is not proven and not shown. How bad it is only sorts the list. What was held back is kept in the report with the reason.
5. **Placing.** Findings are put on the lines of the change and ranked.

**Secrets stay here.** Before anything goes to an AI, every text in it is hidden: what stands in quotes, in settings, and the words of comments and messages that are no names of your project. The AI is first asked which of these gaps can be a secret, by their place alone, and is then shown only the others. A secret stays a word like `[a secret]` in the change, in what readers look up and in commit messages; reports have none in them either. When the AI does not answer that question, nothing is sent. A word in a comment is shown only when the AI can guess it from its place. It can be wrong: `docs/HEURISTICS.md` has the numbers. A coding agent that opens files with its own tools sees them as they are.

The review never runs the project's code. `wrkr verify` does: it takes the same reading and runs its tests.

Model default: `claude-haiku-5-5`. Override it with `--model` or `WRKR_MODEL`, and only the reader who settles the suspicions with `--judge-model` or `WRKR_JUDGE_MODEL`.

Benchmark results and cost per review are in `bench/RESULTS.md`.
